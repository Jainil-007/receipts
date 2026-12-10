'use strict';
/* Offline text reader for receipt photos.
   PaddleOCR PP-OCRv4 models (text finder + line reader + upside-down check) run
   on this computer through onnxruntime-web. Nothing leaves the computer. */
(function (root) {
  const DET_MEAN = [0.485, 0.456, 0.406], DET_STD = [0.229, 0.224, 0.225]; // in B, G, R order (as PaddleOCR feeds BGR)
  const REC_H = 48, REC_MAX_W = 1600, REC_BATCH = 8;

  function makeCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h));
    return c;
  }

  function quarterTurn(src, deg) {
    deg = ((deg % 360) + 360) % 360;
    if (!deg) return src;
    const swap = deg === 90 || deg === 270;
    const c = makeCanvas(swap ? src.height : src.width, swap ? src.width : src.height);
    const ctx = c.getContext('2d');
    ctx.translate(c.width / 2, c.height / 2);
    ctx.rotate(deg * Math.PI / 180);
    ctx.drawImage(src, -src.width / 2, -src.height / 2);
    return c;
  }

  /* ---------- text finder (DB) post-processing ---------- */
  function findBoxes(prob, w, h, thresh, boxThresh) {
    const n = w * h;
    const bin = new Uint8Array(n);
    for (let i = 0; i < n; i++) bin[i] = prob[i] > thresh ? 1 : 0;
    const seen = new Uint8Array(n);
    const stack = new Int32Array(n);
    const pix = new Int32Array(n);
    const boxes = [];
    for (let s = 0; s < n; s++) {
      if (!bin[s] || seen[s]) continue;
      let sp = 0, np = 0;
      stack[sp++] = s; seen[s] = 1;
      let sx = 0, sy = 0, sp_ = 0;
      while (sp) {
        const p = stack[--sp];
        pix[np++] = p;
        const x = p % w, y = (p / w) | 0;
        sx += x; sy += y; sp_ += prob[p];
        if (x > 0 && bin[p - 1] && !seen[p - 1]) { seen[p - 1] = 1; stack[sp++] = p - 1; }
        if (x < w - 1 && bin[p + 1] && !seen[p + 1]) { seen[p + 1] = 1; stack[sp++] = p + 1; }
        if (y > 0 && bin[p - w] && !seen[p - w]) { seen[p - w] = 1; stack[sp++] = p - w; }
        if (y < h - 1 && bin[p + w] && !seen[p + w]) { seen[p + w] = 1; stack[sp++] = p + w; }
      }
      if (np < 8) continue;
      const score = sp_ / np;
      if (score < boxThresh) continue;
      const mx = sx / np, my = sy / np;
      let cxx = 0, cyy = 0, cxy = 0;
      for (let i = 0; i < np; i++) {
        const p = pix[i], dx = (p % w) - mx, dy = ((p / w) | 0) - my;
        cxx += dx * dx; cyy += dy * dy; cxy += dx * dy;
      }
      const th = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
      const ux = Math.cos(th), uy = Math.sin(th);
      let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
      for (let i = 0; i < np; i++) {
        const p = pix[i], dx = (p % w) - mx, dy = ((p / w) | 0) - my;
        const u = dx * ux + dy * uy, v = -dx * uy + dy * ux;
        if (u < u0) u0 = u; if (u > u1) u1 = u; if (v < v0) v0 = v; if (v > v1) v1 = v;
      }
      let bw = u1 - u0 + 1, bh = v1 - v0 + 1;
      if (Math.min(bw, bh) < 2.5) continue;
      const cu = (u0 + u1) / 2, cv = (v0 + v1) / 2;
      const cx = mx + cu * ux - cv * uy + 0.5, cy = my + cu * uy + cv * ux + 0.5;
      // grow the shrunk text region back to the full text size ("unclip")
      const d = (bw * bh) * 1.6 / (2 * (bw + bh));
      bw += 2 * d; bh += 2 * d;
      boxes.push({ cx, cy, w: bw, h: bh, angle: th, score });
    }
    return boxes;
  }

  class Reader {
    static async create(baseUrl) {
      const at = p => new URL(p, baseUrl || location.href).href;
      ort.env.wasm.wasmPaths = at('lib/ort/');
      const cores = navigator.hardwareConcurrency || 2;
      ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(4, cores - 1)) : 1;
      const opts = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
      const r = new Reader();
      r.det = await ort.InferenceSession.create(at('lib/models/det.onnx'), opts);
      r.rec = await ort.InferenceSession.create(at('lib/models/rec.onnx'), opts);
      r.cls = await ort.InferenceSession.create(at('lib/models/cls.onnx'), opts);
      const keys = (await (await fetch(at('lib/models/keys.txt'))).text()).replace(/\r/g, '').split('\n');
      if (keys.length && keys[keys.length - 1] === '') keys.pop();
      r.chars = [''].concat(keys, [' ']);
      return r;
    }

    /* Finds text regions. Returns boxes in the coordinates of `canvas`. */
    async detect(canvas, opt) {
      opt = opt || {};
      const W = canvas.width, H = canvas.height;
      const minSide = opt.minSide || 960, maxSide = opt.maxSide || 2400;
      let k = minSide / Math.min(W, H);
      if (Math.max(W, H) * k > maxSide) k = maxSide / Math.max(W, H);
      k = Math.min(k, 2.5);
      const w = Math.max(32, Math.round(W * k / 32) * 32), h = Math.max(32, Math.round(H * k / 32) * 32);
      const c = makeCanvas(w, h);
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(canvas, 0, 0, w, h);
      const px = ctx.getImageData(0, 0, w, h).data;
      c.width = 0; c.height = 0; // free the canvas memory (iPhones allow only a limited amount)
      const plane = w * h, data = new Float32Array(3 * plane);
      for (let i = 0, j = 0; j < plane; i += 4, j++) {
        data[j] = (px[i + 2] / 255 - DET_MEAN[0]) / DET_STD[0];
        data[plane + j] = (px[i + 1] / 255 - DET_MEAN[1]) / DET_STD[1];
        data[2 * plane + j] = (px[i] / 255 - DET_MEAN[2]) / DET_STD[2];
      }
      const out = await this.det.run({ [this.det.inputNames[0]]: new ort.Tensor('float32', data, [1, 3, h, w]) });
      const prob = out[this.det.outputNames[0]].data;
      const boxes = findBoxes(prob, w, h, 0.3, 0.5);
      const sx = W / w, sy = H / h;
      return boxes.map(b => {
        // scale the rotated box back (sx and sy are almost equal)
        const ux = Math.cos(b.angle), uy = Math.sin(b.angle);
        const ax = ux * sx, ay = uy * sy;      // scaled long axis direction
        const bx = -uy * sx, by = ux * sy;     // scaled short axis direction
        return {
          cx: b.cx * sx, cy: b.cy * sy,
          w: b.w * Math.hypot(ax, ay), h: b.h * Math.hypot(bx, by),
          angle: Math.atan2(ay, ax), score: b.score,
        };
      });
    }

    /* Cuts one box out of the photo, straightened, at the given height. */
    crop(src, b, height, maxW) {
      let w = b.w, hh = b.h, ang = b.angle;
      if (hh > w * 1.5) { const t = w; w = hh; hh = t; ang += Math.PI / 2; } // tall box: text runs along the other side
      const scale = height / hh;
      const dw = Math.max(8, Math.min(maxW, Math.round(w * scale)));
      const c = makeCanvas(dw, height);
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, dw, height);
      ctx.translate(dw / 2, height / 2);
      ctx.scale(dw / w, scale);
      ctx.rotate(-ang);
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(src, -b.cx, -b.cy);
      return c;
    }

    fillTensor(data, idx, canvasList, height, width) {
      for (let n = 0; n < canvasList.length; n++) {
        const c = canvasList[n];
        const px = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        const plane = height * width, base = (idx + n) * 3 * plane;
        for (let y = 0; y < height; y++) for (let x = 0; x < c.width; x++) {
          const i = (y * c.width + x) * 4, j = y * width + x;
          data[base + j] = (px[i + 2] / 255 - 0.5) / 0.5;
          data[base + plane + j] = (px[i + 1] / 255 - 0.5) / 0.5;
          data[base + 2 * plane + j] = (px[i] / 255 - 0.5) / 0.5;
        }
      }
    }

    /* Probability that the text in these boxes is upside down. */
    async upsideDown(src, boxes) {
      const pick = boxes.filter(b => Math.max(b.w, b.h) > 2.5 * Math.min(b.w, b.h))
        .sort((a, b) => Math.max(b.w, b.h) - Math.max(a.w, a.h)).slice(0, 12);
      if (!pick.length) return 0;
      const crops = pick.map(b => this.crop(src, b, 48, 192));
      const data = new Float32Array(crops.length * 3 * 48 * 192);
      this.fillTensor(data, 0, crops, 48, 192);
      for (const c of crops) { c.width = 0; c.height = 0; }
      const out = await this.cls.run({ [this.cls.inputNames[0]]: new ort.Tensor('float32', data, [crops.length, 3, 48, 192]) });
      const p = out[this.cls.outputNames[0]].data;
      let s = 0;
      for (let i = 0; i < crops.length; i++) s += p[i * 2 + 1];
      return s / crops.length;
    }

    /* Reads the text in each box. */
    async recognize(src, boxes) {
      const items = boxes.map(b => {
        const c = this.crop(src, b, REC_H, REC_MAX_W);
        return { b, c };
      }).sort((a, b) => a.c.width - b.c.width);
      for (let s = 0; s < items.length; s += REC_BATCH) {
        const batch = items.slice(s, s + REC_BATCH);
        const width = Math.max(...batch.map(it => it.c.width));
        const data = new Float32Array(batch.length * 3 * REC_H * width); // zero padding = mid gray, as PaddleOCR does
        this.fillTensor(data, 0, batch.map(it => it.c), REC_H, width);
        for (const it of batch) { it.c.width = 0; it.c.height = 0; }
        const out = await this.rec.run({ [this.rec.inputNames[0]]: new ort.Tensor('float32', data, [batch.length, 3, REC_H, width]) });
        const t = out[this.rec.outputNames[0]];
        const [N, T, C] = t.dims;
        const p = t.data;
        for (let n = 0; n < N; n++) {
          let text = '', last = 0, conf = 0, cnt = 0;
          for (let k = 0; k < T; k++) {
            const off = (n * T + k) * C;
            let best = 0, bv = p[off];
            for (let c = 1; c < C; c++) if (p[off + c] > bv) { bv = p[off + c]; best = c; }
            if (best !== 0 && best !== last) { text += this.chars[best] || ''; conf += bv; cnt++; }
            last = best;
          }
          batch[n].b.text = text;
          batch[n].b.conf = cnt ? conf / cnt : 0;
        }
      }
      return boxes;
    }

    /* Full read of a receipt picture.
       Returns { turn: 0|90|180|270, tilt: radians, lines: [text], boxes } where `turn` is
       the quarter turn that makes the picture upright and `tilt` the remaining slant. */
    async read(canvas) {
      let turn = 0, src = canvas;
      let boxes = await this.detect(src);
      const long = bs => bs.filter(b => Math.max(b.w, b.h) > 2.5 * Math.min(b.w, b.h));
      // Sideways photo: most text lines run up/down.
      const L = long(boxes);
      if (L.length >= 3) {
        const vertical = L.filter(b => (b.h > b.w) !== (Math.abs(Math.sin(b.angle)) > 0.707)).length;
        if (vertical > L.length * 0.6) {
          turn = 90; src = quarterTurn(canvas, 90);
          boxes = await this.detect(src);
        }
      }
      // Upside-down photo.
      if (boxes.length && await this.upsideDown(src, boxes) > 0.6) {
        turn = (turn + 180) % 360;
        if (src !== canvas) { src.width = 0; src.height = 0; }
        src = quarterTurn(canvas, turn);
        boxes = await this.detect(src);
      }
      // Slant of the text lines.
      const angs = long(boxes).map(b => {
        let a = b.h > b.w ? b.angle + Math.PI / 2 : b.angle;
        while (a > Math.PI / 2) a -= Math.PI; while (a <= -Math.PI / 2) a += Math.PI;
        return a;
      }).sort((a, b) => a - b);
      const tilt = angs.length ? angs[Math.floor(angs.length / 2)] : 0;

      await this.recognize(src, boxes);
      const lines = this.toLines(boxes.filter(b => b.text && b.text.trim()), tilt);
      return { turn, tilt, lines, boxes, canvas: src };
    }

    /* Puts the boxes into lines, top to bottom, left to right. */
    toLines(boxes, tilt) {
      const c = Math.cos(-tilt), s = Math.sin(-tilt);
      const items = boxes.map(b => {
        const x = b.cx * c - b.cy * s, y = b.cx * s + b.cy * c;
        const hh = Math.min(b.w, b.h), ww = Math.max(b.w, b.h);
        return { x, y, x0: x - ww / 2, hh, text: b.text.trim() };
      }).sort((a, b) => a.y - b.y);
      const lines = [];
      for (const it of items) {
        let best = null, bd = Infinity;
        for (const ln of lines.slice(-4)) {
          const d = Math.abs(ln.y - it.y);
          if (d < 0.55 * Math.min(ln.hh, it.hh) && d < bd) { bd = d; best = ln; }
        }
        if (best) { best.items.push(it); best.y = (best.y * (best.items.length - 1) + it.y) / best.items.length; }
        else lines.push({ y: it.y, hh: it.hh, items: [it] });
      }
      return lines.map(ln => ln.items.sort((a, b) => a.x0 - b.x0).map(i => i.text).join('  '));
    }
  }

  root.ReceiptReader = Reader;
  root.quarterTurn = quarterTurn;
})(typeof window !== 'undefined' ? window : globalThis);
