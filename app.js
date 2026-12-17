(function(){
  const APP = {
    pages: [],
    currentIndex: 0,
    filter: 'original',
    contrast: 1,
    brightness: 1,
    dragging: null,
    touchId: null,
    dragItem: null,
    dragIndex: 0,
    dragStartY: 0,
    loupeActive: false,
    loupeTargetX: 0,
    loupeTargetY: 0,
    loupeCurrentX: 0,
    loupeCurrentY: 0,

    canvas: document.getElementById('main-canvas'),
    ctx: null,
    viewer: document.getElementById('viewer'),
    loupeEl: document.getElementById('loupe'),
    loupeCtx: document.getElementById('loupe-canvas').getContext('2d'),
    fileInput: document.getElementById('file-input'),
    appEl: document.getElementById('app'),
    toastEl: document.getElementById('toast'),

    imgRect: { x: 0, y: 0, w: 0, h: 0 },
    scale: 1,

    init: function(){
      this.ctx = this.canvas.getContext('2d', { alpha: false });
      this.bindUI();
      window.addEventListener('resize', () => this.resize());
      this.resize();
      this.loadSample();
      this.animateLoupe();
    },

    bindUI: function(){
      this.fileInput.addEventListener('change', (e) => {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        const url = URL.createObjectURL(file);
        this.loadImageFromUrl(url);
      });

      document.getElementById('btn-menu').addEventListener('click', () => this.fileInput.click());

      document.getElementById('btn-auto').addEventListener('click', () => this.autoDetect());
      document.getElementById('btn-reset').addEventListener('click', () => this.resetCorners());
      document.getElementById('btn-scan').addEventListener('click', () => this.scan());

      document.querySelectorAll('.corner').forEach(el => {
        el.style.pointerEvents = 'auto';
        el.addEventListener('touchstart', (e) => this.onCornerTouchStart(e, el.dataset.corner), { passive: false });
        el.addEventListener('mousedown', (e) => this.onCornerMouseStart(e, el.dataset.corner));
      });

      window.addEventListener('touchmove', (e) => this.onTouchMove(e), { passive: false });
      window.addEventListener('touchend', (e) => this.onTouchEnd(e));
      window.addEventListener('mouseup', () => this.onTouchEnd());

      document.querySelectorAll('.filter-chip').forEach(chip => {
        chip.addEventListener('click', () => {
          this.filter = chip.dataset.filter;
          this.appEl.setAttribute('data-filter', this.filter);
          this.updateFilterUI();
          this.renderPreview();
        });
      });
      document.getElementById('slider-contrast').addEventListener('input', (e) => {
        this.contrast = parseFloat(e.target.value);
        this.renderPreview();
      });
      document.getElementById('slider-brightness').addEventListener('input', (e) => {
        this.brightness = parseFloat(e.target.value);
        this.renderPreview();
      });
      document.getElementById('btn-close-filters').addEventListener('click', () => this.closePanel('panel-filters'));

      document.getElementById('btn-add-page').addEventListener('click', () => this.fileInput.click());
      document.getElementById('btn-close-manager').addEventListener('click', () => this.closePanel('page-manager'));
      document.getElementById('page-list').addEventListener('touchstart', (e) => this.onPageListTouchStart(e), { passive: false });
      document.getElementById('page-list').addEventListener('touchmove', (e) => this.onPageListTouchMove(e), { passive: false });
      document.getElementById('page-list').addEventListener('touchend', (e) => this.onPageListTouchEnd(e));

      document.getElementById('btn-download-single').addEventListener('click', () => this.downloadSingle());
      document.getElementById('btn-download-all').addEventListener('click', () => this.downloadAll());
      document.getElementById('btn-close-export').addEventListener('click', () => this.closePanel('export-sheet'));
    },

    animateLoupe: function(){
      if (this.loupeActive) {
        const lerp = 0.35;
        this.loupeCurrentX += (this.loupeTargetX - this.loupeCurrentX) * lerp;
        this.loupeCurrentY += (this.loupeTargetY - this.loupeCurrentY) * lerp;
        this.loupeEl.style.left = this.loupeCurrentX + 'px';
        this.loupeEl.style.top = (this.loupeCurrentY - 160) + 'px';
      }
      requestAnimationFrame(() => this.animateLoupe());
    },

    resize: function(){
      const v = this.viewer;
      const rect = v.getBoundingClientRect();
      this.canvas.width = rect.width;
      this.canvas.height = rect.height;
      this.ctx = this.canvas.getContext('2d', { alpha: false });
      if (this.pages.length === 0) return;
      if (this.appEl.getAttribute('data-state') === 'scanning') {
        const page = this.getCurrentPage();
        if (page && page.scanned) this.drawScanned(page.scanned);
      } else {
        this.drawViewer();
      }
    },

    loadSample: function(){
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="900"><rect width="100%" height="100%" fill="#d8d8d8"/><polygon points="120,100 1080,180 1000,760 160,700" fill="#ffffff" stroke="#999999" stroke-width="4"/><line x1="200" y1="260" x2="950" y2="300" stroke="#bbb" stroke-width="2"/><line x1="200" y1="340" x2="900" y2="390" stroke="#bbb" stroke-width="2"/><line x1="200" y1="420" x2="850" y2="480" stroke="#bbb" stroke-width="2"/><line x1="200" y1="500" x2="800" y2="570" stroke="#bbb" stroke-width="2"/><line x1="200" y1="580" x2="750" y2="660" stroke="#bbb" stroke-width="2"/><text x="600" y="640" font-size="34" text-anchor="middle" fill="#999999">דוגמת מסמך סרוק</text></svg>`;
      const blob = new Blob([svg], { type: 'image/svg+xml' });
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        this.addPageFromImage(img, true);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        this.showToast('לא ניתן לטעון את תמונת הדוגמה');
      };
      img.src = url;
    },

    loadImageFromUrl: function(url){
      const img = new Image();
      img.onload = () => this.addPageFromImage(img, false);
      img.onerror = () => {
        URL.revokeObjectURL(url);
        this.showToast('לא ניתן לטעון את התמונה');
      };
      img.src = url;
    },

    addPageFromImage: function(img, isSample){
      const page = {
        id: Date.now() + Math.random(),
        img: img,
        corners: [
          { x: 0, y: 0 },
          { x: img.width, y: 0 },
          { x: img.width, y: img.height },
          { x: 0, y: img.height }
        ],
        filter: 'original',
        contrast: 1,
        brightness: 1,
        scanned: null,
        scannedRaw: null
      };
      this.pages.push(page);
      this.currentIndex = this.pages.length - 1;
      this.appEl.setAttribute('data-state', 'idle');
      this.closeAllPanels();
      this.drawViewer();
      this.renderPageManager();
      if (isSample) this.showToast('נטענה תמונת דוגמה – גרור את הפינות למסמך');
    },

    getCurrentPage: function(){
      return this.pages[this.currentIndex];
    },

    drawViewer: function(){
      const page = this.getCurrentPage();
      if (!page) return;
      const c = this.canvas;
      const ctx = this.ctx;
      const w = c.width, h = c.height;
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = '#0b0d12';
      ctx.fillRect(0, 0, w, h);

      const img = page.img;
      const scale = Math.min(w / img.width, h / img.height);
      const dispW = img.width * scale;
      const dispH = img.height * scale;
      const x = (w - dispW) / 2;
      const y = (h - dispH) / 2;

      this.scale = scale;
      this.imgRect = { x, y, w: dispW, h: dispH };

      ctx.drawImage(img, x, y, dispW, dispH);

      page.corners.forEach((corner, i) => {
        const el = document.querySelector(`.corner[data-corner="${['tl','tr','br','bl'][i]}"]`);
        const dx = x + corner.x * scale;
        const dy = y + corner.y * scale;
        el.style.left = dx + 'px';
        el.style.top = dy + 'px';
        el.style.display = '';
      });

      ctx.strokeStyle = 'rgba(245,158,11,0.35)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      const pts = page.corners.map(c => ({ x: x + c.x * scale, y: y + c.y * scale }));
      ctx.moveTo(pts[0].x, pts[0].y);
      ctx.lineTo(pts[1].x, pts[1].y);
      ctx.lineTo(pts[2].x, pts[2].y);
      ctx.lineTo(pts[3].x, pts[3].y);
      ctx.closePath();
      ctx.stroke();
    },

    displayToImage: function(dx, dy){
      const page = this.getCurrentPage();
      if (!page) return null;
      const ix = (dx - this.imgRect.x) / this.scale;
      const iy = (dy - this.imgRect.y) / this.scale;
      return { x: Math.max(0, Math.min(page.img.width, ix)), y: Math.max(0, Math.min(page.img.height, iy)) };
    },

    onCornerTouchStart: function(e, corner){
      e.preventDefault();
      const touch = e.touches[0];
      this.startDrag(corner, touch.clientX, touch.clientY, touch.identifier);
    },
    onCornerMouseStart: function(e, corner){
      this.startDrag(corner, e.clientX, e.clientY, 'mouse');
    },
    startDrag: function(corner, clientX, clientY, id){
      this.dragging = corner;
      this.touchId = id;
      const rect = this.viewer.getBoundingClientRect();
      const dx = clientX - rect.left;
      const dy = clientY - rect.top;
      const img = this.displayToImage(dx, dy);
      if (!img) return;
      this.appEl.setAttribute('data-state', 'editing');
      this.startCorner = { ...img };
      this.startTouch = { x: dx, y: dy };
      this.loupeActive = true;
      this.loupeTargetX = dx;
      this.loupeTargetY = dy;
      this.loupeCurrentX = dx;
      this.loupeCurrentY = dy;
      this.updateLoupe(dx, dy);
      this.loupeEl.style.display = 'block';
      const cornerEl = document.querySelector(`.corner[data-corner="${corner}"]`);
      if (cornerEl) cornerEl.classList.add('pressed');
      if (navigator.vibrate) navigator.vibrate(10);
    },
    onTouchMove: function(e){
      if (!this.dragging) return;
      if (this.touchId === 'mouse') {
        e.preventDefault();
        this.moveDrag(e.clientX, e.clientY);
        return;
      }
      for (let i = 0; i < e.touches.length; i++) {
        if (e.touches[i].identifier === this.touchId) {
          e.preventDefault();
          this.moveDrag(e.touches[i].clientX, e.touches[i].clientY);
          return;
        }
      }
    },
    moveDrag: function(clientX, clientY){
      const rect = this.viewer.getBoundingClientRect();
      const dx = clientX - rect.left;
      const dy = clientY - rect.top;
      const img = this.displayToImage(dx, dy);
      if (!img) return;
      const page = this.getCurrentPage();
      const idx = ['tl','tr','br','bl'].indexOf(this.dragging);
      page.corners[idx] = img;
      this.drawViewer();
      this.loupeTargetX = dx;
      this.loupeTargetY = dy;
      this.updateLoupe(dx, dy);
    },
    updateLoupe: function(dx, dy){
      const size = 150;
      const zoom = 3;
      const half = size / 2;
      const lctx = this.loupeCtx;
      lctx.save();
      lctx.clearRect(0, 0, size, size);
      const sourceX = dx - half / zoom;
      const sourceY = dy - half / zoom;
      lctx.drawImage(this.canvas, sourceX, sourceY, size / zoom, size / zoom, 0, 0, size, size);
      lctx.strokeStyle = '#f59e0b';
      lctx.lineWidth = 2;
      lctx.beginPath();
      lctx.moveTo(half - 12, half); lctx.lineTo(half + 12, half);
      lctx.moveTo(half, half - 12); lctx.lineTo(half, half + 12);
      lctx.stroke();
      lctx.restore();
    },
    onTouchEnd: function(){
      if (!this.dragging) return;
      document.querySelectorAll('.corner.pressed').forEach(el => el.classList.remove('pressed'));
      this.dragging = null;
      this.touchId = null;
      this.startCorner = null;
      this.startTouch = null;
      this.loupeActive = false;
      this.loupeEl.style.display = 'none';
      this.appEl.setAttribute('data-state', 'idle');
    },

    autoDetect: function(){
      const page = this.getCurrentPage();
      if (!page) return;
      const img = page.img;
      const w = img.width, h = img.height;
      const margin = Math.min(w, h) * 0.05;
      page.corners = [
        { x: margin, y: margin },
        { x: w - margin, y: margin },
        { x: w - margin, y: h - margin },
        { x: margin, y: h - margin }
      ];
      this.drawViewer();
      this.showToast('זוהה מסמך בגבולות התמונה');
    },

    resetCorners: function(){
      const page = this.getCurrentPage();
      if (!page) return;
      page.corners = [
        { x: 0, y: 0 },
        { x: page.img.width, y: 0 },
        { x: page.img.width, y: page.img.height },
        { x: 0, y: page.img.height }
      ];
      this.drawViewer();
      this.showToast('הפינות אופסו');
    },

    scan: function(){
      const page = this.getCurrentPage();
      if (!page) return;
      const src = page.corners;
      const dist = (a,b) => Math.hypot(a.x - b.x, a.y - b.y);
      const outW = Math.max(dist(src[0], src[1]), dist(src[3], src[2]));
      const outH = Math.max(dist(src[0], src[3]), dist(src[1], src[2]));
      const maxDim = 1600;
      const scale = Math.min(1, maxDim / Math.max(outW, outH));
      const w = Math.round(outW * scale);
      const h = Math.round(outH * scale);
      if (w < 50 || h < 50) { this.showToast('לא ניתן ליישר את המסמך'); return; }

      const warped = this.warpPerspective(page.img, src, w, h);
      page.scannedRaw = warped;
      this.filter = page.filter || 'original';
      this.contrast = page.contrast || 1;
      this.brightness = page.brightness || 1;
      this.appEl.setAttribute('data-filter', this.filter);
      this.renderPreview();
      this.appEl.setAttribute('data-state', 'scanning');
      this.showToast('המסמך יושר ונשמר');
      this.openPanel('panel-filters');
    },

    warpPerspective: function(img, srcCorners, outW, outH){
      const dst = [
        { x: 0, y: 0 },
        { x: outW, y: 0 },
        { x: outW, y: outH },
        { x: 0, y: outH }
      ];
      const h = this.solveHomography(dst, srcCorners);
      const h11 = h[0], h12 = h[1], h13 = h[2];
      const h21 = h[3], h22 = h[4], h23 = h[5];
      const h31 = h[6], h32 = h[7];

      const off = document.createElement('canvas');
      off.width = img.width;
      off.height = img.height;
      const octx = off.getContext('2d', { alpha: false });
      octx.drawImage(img, 0, 0);
      const srcPixels = octx.getImageData(0, 0, img.width, img.height).data;

      const canvas = document.createElement('canvas');
      canvas.width = outW;
      canvas.height = outH;
      const ctx = canvas.getContext('2d', { alpha: false });
      const dstPixels = ctx.createImageData(outW, outH);

      const iw = img.width, ih = img.height;
      for (let v = 0; v < outH; v++) {
        for (let u = 0; u < outW; u++) {
          const den = h31 * u + h32 * v + 1;
          if (Math.abs(den) < 1e-6) continue;
          const x = (h11 * u + h12 * v + h13) / den;
          const y = (h21 * u + h22 * v + h23) / den;
          const idx = (v * outW + u) * 4;
          if (x >= 0 && x <= iw - 1 && y >= 0 && y <= ih - 1) {
            this.bilinear(srcPixels, iw, ih, x, y, dstPixels, idx);
          } else {
            dstPixels[idx] = 255; dstPixels[idx+1] = 255; dstPixels[idx+2] = 255; dstPixels[idx+3] = 255;
          }
        }
      }
      ctx.putImageData(dstPixels, 0, 0);
      return canvas;
    },

    solveHomography: function(src, dst){
      const A = [];
      const b = [];
      for (let i = 0; i < 4; i++) {
        const x = src[i].x, y = src[i].y;
        const u = dst[i].x, v = dst[i].y;
        A.push([x, y, 1, 0, 0, 0, -u*x, -u*y]);
        A.push([0, 0, 0, x, y, 1, -v*x, -v*y]);
        b.push(u);
        b.push(v);
      }
      const n = 8;
      for (let i = 0; i < n; i++) A[i].push(b[i]);
      for (let col = 0; col < n; col++) {
        let maxRow = col;
        for (let row = col + 1; row < n; row++) if (Math.abs(A[row][col]) > Math.abs(A[maxRow][col])) maxRow = row;
        [A[col], A[maxRow]] = [A[maxRow], A[col]];
        const piv = A[col][col];
        if (Math.abs(piv) < 1e-10) continue;
        for (let row = col + 1; row < n; row++) {
          const factor = A[row][col] / piv;
          for (let c = col; c <= n; c++) A[row][c] -= factor * A[col][c];
        }
      }
      const x = new Array(n);
      for (let i = n - 1; i >= 0; i--) {
        let sum = A[i][n];
        for (let j = i + 1; j < n; j++) sum -= A[i][j] * x[j];
        x[i] = sum / A[i][i];
      }
      return x;
    },

    bilinear: function(pixels, w, h, x, y, dst, offset){
      const x0 = Math.floor(x), y0 = Math.floor(y);
      const x1 = Math.min(x0 + 1, w - 1), y1 = Math.min(y0 + 1, h - 1);
      const dx = x - x0, dy = y - y0;
      const w00 = (1 - dx) * (1 - dy);
      const w10 = dx * (1 - dy);
      const w01 = (1 - dx) * dy;
      const w11 = dx * dy;
      const idx00 = (y0 * w + x0) * 4;
      const idx10 = (y0 * w + x1) * 4;
      const idx01 = (y1 * w + x0) * 4;
      const idx11 = (y1 * w + x1) * 4;
      for (let c = 0; c < 4; c++) {
        let val = pixels[idx00 + c] * w00 + pixels[idx10 + c] * w10 + pixels[idx01 + c] * w01 + pixels[idx11 + c] * w11;
        dst[offset + c] = val;
      }
    },

    applyFilterToCanvas: function(canvas, filter, contrast, brightness){
      const ctx = canvas.getContext('2d', { alpha: false });
      const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const data = imgData.data;
      for (let i = 0; i < data.length; i += 4) {
        let r = data[i], g = data[i+1], b = data[i+2];
        if (filter === 'bw') {
          const gray = 0.299 * r + 0.587 * g + 0.114 * b;
          r = g = b = gray;
        } else if (filter === 'enhanced') {
          const avg = (r + g + b) / 3;
          r = avg + (r - avg) * 1.25;
          g = avg + (g - avg) * 1.25;
          b = avg + (b - avg) * 1.25;
        }
        const c = contrast;
        const br = (brightness - 1) * 60;
        r = r * c + br;
        g = g * c + br;
        b = b * c + br;
        data[i] = this.clamp(r);
        data[i+1] = this.clamp(g);
        data[i+2] = this.clamp(b);
      }
      ctx.putImageData(imgData, 0, 0);
      return canvas;
    },

    clamp: function(v){ return Math.max(0, Math.min(255, v)); },

    drawScanned: function(canvas){
      const c = this.canvas;
      const ctx = this.ctx;
      const w = c.width, h = c.height;
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = '#0b0d12';
      ctx.fillRect(0, 0, w, h);
      const scale = Math.min(w / canvas.width, h / canvas.height);
      const dw = canvas.width * scale;
      const dh = canvas.height * scale;
      const dx = (w - dw) / 2;
      const dy = (h - dh) / 2;
      ctx.drawImage(canvas, dx, dy, dw, dh);
      this.imgRect = { x: dx, y: dy, w: dw, h: dh };
      this.scale = scale;
      document.querySelectorAll('.corner').forEach(el => el.style.display = 'none');
    },

    renderPreview: function(){
      const page = this.getCurrentPage();
      if (!page || !page.scannedRaw) return;
      const filtered = this.applyFilterToCanvas(page.scannedRaw, this.filter, this.contrast, this.brightness);
      page.scanned = filtered;
      page.filter = this.filter;
      page.contrast = this.contrast;
      page.brightness = this.brightness;
      this.drawScanned(filtered);
      this.updateFilterUI();
    },

    updateFilterUI: function(){
      document.querySelectorAll('.filter-chip').forEach(chip => {
        chip.classList.toggle('active', chip.dataset.filter === this.filter);
      });
      document.getElementById('slider-contrast').value = this.contrast;
      document.getElementById('slider-brightness').value = this.brightness;
    },

    closeAllPanels: function(){
      ['panel-filters','page-manager','export-sheet'].forEach(id => {
        document.getElementById(id).style.display = 'none';
      });
    },
    closePanel: function(id){ document.getElementById(id).style.display = 'none'; },
    openPanel: function(id){ document.getElementById(id).style.display = 'flex'; },

    renderPageManager: function(){
      const list = document.getElementById('page-list');
      list.innerHTML = '';
      this.pages.forEach((page, idx) => {
        const item = document.createElement('div');
        item.className = 'page-item';
        item.dataset.pageId = page.id;
        item.style.opacity = idx === this.currentIndex ? '1' : '0.7';
        const thumb = document.createElement('img');
        thumb.className = 'page-thumb';
        thumb.src = page.scanned ? page.scanned.toDataURL('image/png') : page.img.src;
        const info = document.createElement('div');
        info.className = 'page-info';
        info.textContent = `עמוד ${idx + 1}`;
        const handle = document.createElement('div');
        handle.className = 'drag-handle';
        handle.textContent = '≡';
        const del = document.createElement('button');
        del.className = 'delete_btn';
        del.textContent = 'מחק';
        del.addEventListener('click', (e) => { e.stopPropagation(); this.deletePage(idx); });
        item.addEventListener('click', () => {
          this.currentIndex = idx;
          const p = this.getCurrentPage();
          this.filter = p.filter || 'original';
          this.contrast = p.contrast || 1;
          this.brightness = p.brightness || 1;
          this.appEl.setAttribute('data-filter', this.filter);
          this.appEl.setAttribute('data-state', p.scanned ? 'scanning' : 'idle');
          this.closeAllPanels();
          if (p.scanned) {
            this.drawScanned(p.scanned);
            this.updateFilterUI();
          } else {
            this.drawViewer();
          }
          this.renderPageManager();
        });
        item.appendChild(handle);
        item.appendChild(thumb);
        item.appendChild(info);
        item.appendChild(del);
        list.appendChild(item);
      });
    },

    deletePage: function(idx){
      if (this.pages.length <= 1) { this.showToast('לא ניתן למחוק את העמוד האחרון'); return; }
      this.pages.splice(idx, 1);
      if (this.currentIndex >= this.pages.length) this.currentIndex = this.pages.length - 1;
      this.appEl.setAttribute('data-state','idle');
      this.closeAllPanels();
      this.drawViewer();
      this.renderPageManager();
      this.showToast('עמוד נמחק');
    },

    downloadSingle: function(){
      const page = this.getCurrentPage();
      if (!page || !page.scanned) { this.showToast('אין עמוד סרוק להורדה'); return; }
      const link = document.createElement('a');
      link.download = `עמוד_${this.currentIndex + 1}.png`;
      link.href = page.scanned.toDataURL('image/png');
      link.click();
      this.closeAllPanels();
    },
    downloadAll: function(){
      const scanned = this.pages.filter(p => p.scanned);
      if (scanned.length === 0) { this.showToast('אין עמודים סרוקים להורדה'); return; }
      const maxW = Math.max(...scanned.map(p => p.scanned.width));
      let totalH = 0;
      scanned.forEach(p => totalH += p.scanned.height + 20);
      totalH -= 20;
      const canvas = document.createElement('canvas');
      canvas.width = maxW;
      canvas.height = totalH;
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, maxW, totalH);
      let y = 0;
      scanned.forEach(p => {
        ctx.drawImage(p.scanned, (maxW - p.scanned.width) / 2, y);
        y += p.scanned.height + 20;
      });
      const link = document.createElement('a');
      link.download = 'מסמך_מלא.png';
      link.href = canvas.toDataURL('image/png');
      link.click();
      this.closeAllPanels();
    },

    showToast: function(msg){
      this.toastEl.textContent = msg;
      this.toastEl.style.display = 'block';
      setTimeout(() => { this.toastEl.style.display = 'none'; }, 3000);
    },

    onPageListTouchStart: function(e){
      const target = e.target.closest('.page-item');
      if (!target) return;
      this.dragItem = target;
      this.dragIndex = Array.from(target.parentNode.children).indexOf(target);
      this.dragStartY = e.touches[0].clientY;
      target.classList.add('dragging');
    },
    onPageListTouchMove: function(e){
      if (!this.dragItem) return;
      e.preventDefault();
      const y = e.touches[0].clientY;
      const dy = y - this.dragStartY;
      this.dragItem.style.transform = `translateY(${dy}px)`;
    },
    onPageListTouchEnd: function(e){
      if (!this.dragItem) return;
      const list = document.getElementById('page-list');
      const children = Array.from(list.children);
      const endY = e.changedTouches[0].clientY;
      const rect = list.getBoundingClientRect();
      const touchY = endY - rect.top;
      let targetIndex = this.dragIndex;
      for (let i = 0; i < children.length; i++) {
        const childRect = children[i].getBoundingClientRect();
        if (touchY >= childRect.top && touchY <= childRect.bottom) {
          targetIndex = i;
          break;
        }
      }
      if (targetIndex !== this.dragIndex) {
        const moved = this.pages.splice(this.dragIndex, 1)[0];
        this.pages.splice(targetIndex, 0, moved);
        if (this.currentIndex === this.dragIndex) this.currentIndex = targetIndex;
        else if (this.currentIndex === targetIndex) this.currentIndex = this.dragIndex;
        else if (this.currentIndex > this.dragIndex && this.currentIndex <= targetIndex) this.currentIndex--;
        else if (this.currentIndex < this.dragIndex && this.currentIndex >= targetIndex) this.currentIndex++;
        this.renderPageManager();
        this.drawViewer();
      }
      this.dragItem.style.transform = '';
      this.dragItem.classList.remove('dragging');
      this.dragItem = null;
    }
  };

  APP.init();
})();