/**
 * Document Scanner - Client-side document scanning with perspective correction
 * All processing happens locally in the browser
 */

// ============================================================================
// CONSTANTS & CONFIGURATION
// ============================================================================

const STORAGE_KEY = 'scanner_doc_v1';
const LOUPE_SCALE = 2;
const LOUPE_DIAMETER = 110;
const LOUPE_OFFSET_Y = 28;
const CORNER_RADIUS = 14; // 28px diameter / 2
const AUTO_DETECT_DOWNSAMPLE = 512; // Max dimension for edge detection
const SAMPLE_IMAGE_URL = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(`
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 600" width="800" height="600">
  <defs>
    <filter id="paper-shadow" x="-30%" y="-30%" width="160%" height="160%">
      <feDropShadow dx="0" dy="12" stdDeviation="10" flood-color="#000" flood-opacity="0.18"/>
    </filter>
    <filter id="desk-shadow" x="-20%" y="-20%" width="140%" height="140%">
      <feDropShadow dx="0" dy="4" stdDeviation="6" flood-color="#000" flood-opacity="0.12"/>
    </filter>
    <pattern id="paper-texture" x="0" y="0" width="4" height="4" patternUnits="userSpaceOnUse">
      <rect width="4" height="4" fill="#FAFAFA"/>
      <circle cx="1" cy="1" r="0.5" fill="#F0F0F0" opacity="0.4"/>
      <circle cx="3" cy="3" r="0.5" fill="#F0F0F0" opacity="0.3"/>
      <circle cx="2" cy="0" r="0.3" fill="#E8E8E8" opacity="0.3"/>
      <circle cx="0" cy="2" r="0.3" fill="#E8E8E8" opacity="0.3"/>
    </pattern>
    <linearGradient id="paper-gradient" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#FFFFFF"/>
      <stop offset="100%" stop-color="#F5F5F5"/>
    </linearGradient>
    <linearGradient id="desk-gradient" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#1E1E24"/>
      <stop offset="100%" stop-color="#16161B"/>
    </linearGradient>
  </defs>
  <!-- Desk surface with subtle perspective -->
  <rect x="0" y="420" width="800" height="180" fill="url(#desk-gradient)" filter="url(#desk-shadow)"/>
  <line x1="0" y1="420" x2="800" y2="420" stroke="#2A2A30" stroke-width="1.5"/>
  <!-- Document paper with realistic shadow and texture -->
  <polygon points="140,390 660,375 640,110 120,125" fill="url(#paper-gradient)" filter="url(#paper-shadow)"/>
  <polygon points="140,390 660,375 640,110 120,125" fill="url(#paper-texture)"/>
  <polygon points="140,390 660,375 640,110 120,125" fill="none" stroke="#D0D0D8" stroke-width="1.5"/>
  <!-- Subtle page edge highlight -->
  <polyline points="140,390 120,125 640,110" fill="none" stroke="#FFFFFF" stroke-width="1" opacity="0.6"/>
  <!-- Text lines - clean, well within margins, varying lengths -->
  <g stroke="#4A4A54" stroke-width="1.3" opacity="0.75" font-family="system-ui, sans-serif">
    <line x1="185" y1="165" x2="580" y2="163"/>
    <line x1="185" y1="195" x2="540" y2="193"/>
    <line x1="185" y1="225" x2="600" y2="223"/>
    <line x1="185" y1="255" x2="470" y2="254"/>
    <line x1="185" y1="285" x2="560" y2="283"/>
    <line x1="185" y1="315" x2="510" y2="313"/>
    <line x1="185" y1="345" x2="585" y2="343"/>
    <line x1="185" y1="375" x2="440" y2="374"/>
  </g>
  <!-- Faint header line -->
  <line x1="185" y1="140" x2="420" y2="139" stroke="#6A6A74" stroke-width="1.8" opacity="0.6"/>
</svg>
`);

const CORNER_ORDER = ['tl', 'tr', 'br', 'bl'];
const CORNER_LABELS = { tl: 'Top-left', tr: 'Top-right', br: 'Bottom-right', bl: 'Bottom-left' };

// ============================================================================
// STATE MANAGEMENT
// ============================================================================

const state = {
  pages: [],
  currentPageIndex: -1,
  currentFilter: 'original',
  contrast: 1,
  brightness: 1,
  isDragging: false,
  dragCorner: null,
  dragStart: { x: 0, y: 0 },
  canvasRect: null,
  imageScale: 1,
  imageOffset: { x: 0, y: 0 },
  sourceImage: null,
  sourceWidth: 0,
  sourceHeight: 0,
  lastAutoCorners: null,
  hasLoadedSample: false
};

// ============================================================================
// DOM ELEMENTS
// ============================================================================

const els = {};

// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================

function $(selector, root = document) {
  return root.querySelector(selector);
}

function $$(selector, root = document) {
  return Array.from(root.querySelectorAll(selector));
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function distance(p1, p2) {
  const dx = p1.x - p2.x;
  const dy = p1.y - p2.y;
  return Math.sqrt(dx * dx + dy * dy);
}

function pointInRect(px, py, rect) {
  return px >= rect.left && px <= rect.right && py >= rect.top && py <= rect.bottom;
}

function showToast(message, duration = 2500) {
  const toast = els.toast;
  toast.textContent = message;
  toast.classList.add('visible');
  clearTimeout(toast._timeout);
  toast._timeout = setTimeout(() => toast.classList.remove('visible'), duration);
}

function showError(message, dismissible = true) {
  const banner = els.errorBanner;
  const msgEl = $('#error-message', banner);
  msgEl.textContent = message;
  const dismissBtn = $('#error-dismiss', banner);
  dismissBtn.style.display = dismissible ? 'inline-block' : 'none';
  banner.classList.add('visible');
}

function hideError() {
  els.errorBanner.classList.remove('visible');
}

function setAppState(stateName) {
  document.getElementById('app').dataset.state = stateName;
}

function setFilterState(filterName) {
  document.getElementById('app').dataset.filter = filterName;
}

// ============================================================================
// SESSION STORAGE PERSISTENCE
// ============================================================================

function saveState() {
  const data = {
    pages: state.pages.map(page => ({
      src: page.src,
      corners: page.corners,
      filter: page.filter,
      contrast: page.contrast,
      brightness: page.brightness,
      correctedBlob: page.correctedBlob ? URL.createObjectURL(page.correctedBlob) : null
    })),
    currentPageIndex: state.currentPageIndex,
    currentFilter: state.currentFilter,
    contrast: state.contrast,
    brightness: state.brightness,
    lastAutoCorners: state.lastAutoCorners
  };
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch (e) {
    console.warn('Failed to save state:', e);
  }
}

function loadState() {
  try {
    const data = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || 'null');
    if (!data) return false;

    // Restore pages
    const loadPromises = data.pages.map(async (pageData, i) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = reject;
        img.src = pageData.src;
      });
      return {
        src: pageData.src,
        img,
        corners: pageData.corners || getDefaultCorners(img.width, img.height),
        filter: pageData.filter || 'original',
        contrast: pageData.contrast || 1,
        brightness: pageData.brightness || 1,
        correctedBlob: pageData.correctedBlob ? await fetch(pageData.correctedBlob).then(r => r.blob()) : null
      };
    });

    Promise.all(loadPromises).then(pages => {
      state.pages = pages;
      state.currentPageIndex = Math.min(data.currentPageIndex, pages.length - 1);
      state.currentFilter = data.currentFilter;
      state.contrast = data.contrast;
      state.brightness = data.brightness;
      state.lastAutoCorners = data.lastAutoCorners;

      if (pages.length > 0) {
        showPage(state.currentPageIndex);
        updateFilmstrip();
        updateUIForPages();
      }
    }).catch(err => {
      console.warn('Failed to restore pages:', err);
      return false;
    });

    return true;
  } catch (e) {
    console.warn('Failed to load state:', e);
    return false;
  }
}

function clearState() {
  sessionStorage.removeItem(STORAGE_KEY);
}

// ============================================================================
// IMAGE LOADING
// ============================================================================

async function loadSampleImage() {
  if (state.hasLoadedSample) return;
  state.hasLoadedSample = true;

  const img = new Image();
  img.crossOrigin = 'anonymous';
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = reject;
    img.src = SAMPLE_IMAGE_URL;
  });

  addPage(img);
}

async function handleFileInput(file) {
  if (!file || !file.type.startsWith('image/')) {
    showError('Please select a valid image file.');
    return;
  }

  const url = URL.createObjectURL(file);
  const img = new Image();
  img.crossOrigin = 'anonymous';
  try {
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = reject;
      img.src = url;
    });
    addPage(img);
    hideError();
  } catch (e) {
    showError('Failed to load image. Please try another file.');
  } finally {
    URL.revokeObjectURL(url);
  }
}

function addPage(img) {
  const corners = getDefaultCorners(img.width, img.height);
  const page = {
    src: img.src,
    img,
    corners,
    filter: 'original',
    contrast: 1,
    brightness: 1,
    correctedBlob: null
  };
  state.pages.push(page);
  state.currentPageIndex = state.pages.length - 1;
  showPage(state.currentPageIndex);
  updateFilmstrip();
  updateUIForPages();
  saveState();
}

function getDefaultCorners(width, height) {
  const margin = Math.min(width, height) * 0.05;
  return {
    tl: { x: margin, y: margin },
    tr: { x: width - margin, y: margin },
    br: { x: width - margin, y: height - margin },
    bl: { x: margin, y: height - margin }
  };
}

function showPage(index) {
  if (index < 0 || index >= state.pages.length) return;

  const page = state.pages[index];
  state.currentPageIndex = index;
  state.currentFilter = page.filter;
  state.contrast = page.contrast;
  state.brightness = page.brightness;

  // Update source image
  state.sourceImage = page.img;
  state.sourceWidth = page.img.width;
  state.sourceHeight = page.img.height;

  // Draw source image on canvas FIRST (sets imageScale/imageOffset)
  drawSourceImage();

  // THEN restore corners using the computed scale/offset
  if (page.corners) {
    state.lastAutoCorners = { ...page.corners };
    updateCornerHandles(page.corners);
  } else {
    const corners = getDefaultCorners(page.img.width, page.img.height);
    state.lastAutoCorners = { ...corners };
    updateCornerHandles(corners);
  }

  // Update filter UI
  updateFilterUI();

  // Update filmstrip selection
  updateFilmstripSelection();

  setAppState('editing');
  els.emptyState.style.display = 'none';
  els.sourceCanvas.style.display = 'block';
  els.cornerLayer.style.display = 'block';
}

function drawSourceImage() {
  const canvas = els.sourceCanvas;
  const ctx = canvas.getContext('2d');
  const frame = els.imageFrame;
  const frameRect = frame.getBoundingClientRect();

  // Calculate scale to fit image in frame with 24px horizontal and 32px vertical padding
  const paddingX = 24;
  const paddingY = 32;
  const maxWidth = frameRect.width - paddingX * 2;
  const maxHeight = frameRect.height - paddingY * 2;

  const scaleX = maxWidth / state.sourceWidth;
  const scaleY = maxHeight / state.sourceHeight;
  const scale = Math.min(scaleX, scaleY);

  state.imageScale = scale;
  const drawWidth = state.sourceWidth * scale;
  const drawHeight = state.sourceHeight * scale;
  const offsetX = (frameRect.width - drawWidth) / 2;
  const offsetY = (frameRect.height - drawHeight) / 2;

  state.imageOffset = { x: offsetX, y: offsetY };

  canvas.width = state.sourceWidth;
  canvas.height = state.sourceHeight;
  canvas.style.width = `${drawWidth}px`;
  canvas.style.height = `${drawHeight}px`;
  canvas.style.transform = `translate(${offsetX}px, ${offsetY}px)`;

  ctx.drawImage(state.sourceImage, 0, 0, state.sourceWidth, state.sourceHeight);

  // Store canvas rect for coordinate conversion
  state.canvasRect = canvas.getBoundingClientRect();
}

function updateCornerHandles(corners) {
  CORNER_ORDER.forEach(corner => {
    const handle = $(`.corner-handle[data-corner="${corner}"]`, els.cornerLayer);
    const point = corners[corner];
    const screenX = point.x * state.imageScale + state.imageOffset.x;
    const screenY = point.y * state.imageScale + state.imageOffset.y;
    handle.style.left = `${screenX}px`;
    handle.style.top = `${screenY}px`;
  });
  updateQuadOutline(corners);
}

function updateQuadOutline(corners) {
  // Update quad outline polygon (normalized coordinates for SVG viewBox="0 0 1 1")
  const polygon = $('#quad-polygon', els.quadOutline);
  const points = CORNER_ORDER.map(c => `${corners[c].x / state.sourceWidth},${corners[c].y / state.sourceHeight}`).join(' ');
  polygon.setAttribute('points', points);

  // Update quad mask canvas - draw dimmed area OUTSIDE the quad
  drawQuadMask(corners);
}

function drawQuadMask(corners) {
  const canvas = els.quadMask;
  const ctx = canvas.getContext('2d');
  const frame = els.imageFrame;
  const frameRect = frame.getBoundingClientRect();

  // Size canvas to frame
  canvas.width = frameRect.width;
  canvas.height = frameRect.height;

  // Convert corners to screen coordinates
  const screenCorners = CORNER_ORDER.map(c => ({
    x: corners[c].x * state.imageScale + state.imageOffset.x,
    y: corners[c].y * state.imageScale + state.imageOffset.y
  }));

  const [tl, tr, br, bl] = screenCorners;

  ctx.save();
  // Clear
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  // Fill entire frame with dimmed overlay
  ctx.fillStyle = 'rgba(0, 0, 0, 0.45)';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  // Cut out the quad area (destination-over with transparent)
  ctx.globalCompositeOperation = 'destination-out';
  ctx.beginPath();
  ctx.moveTo(tl.x, tl.y);
  ctx.lineTo(tr.x, tr.y);
  ctx.lineTo(br.x, br.y);
  ctx.lineTo(bl.x, bl.y);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function getCurrentCorners() {
  const corners = {};
  CORNER_ORDER.forEach(corner => {
    const handle = $(`.corner-handle[data-corner="${corner}"]`, els.cornerLayer);
    const left = parseFloat(handle.style.left);
    const top = parseFloat(handle.style.top);
    corners[corner] = {
      x: (left - state.imageOffset.x) / state.imageScale,
      y: (top - state.imageOffset.y) / state.imageScale
    };
  });
  return corners;
}

function setCurrentCorners(corners) {
  state.lastAutoCorners = { ...corners };
  updateCornerHandles(corners);
  savePageState();
}

// ============================================================================
// CORNER DRAGGING & LOUPE
// ============================================================================

function handlePointerDown(e, corner) {
  if (state.isDragging) return;

  e.preventDefault();
  state.isDragging = true;
  state.dragCorner = corner;
  const handle = $(`.corner-handle[data-corner="${corner}"]`, els.cornerLayer);
  handle.classList.add('dragging');

  const clientX = e.touches ? e.touches[0].clientX : e.clientX;
  const clientY = e.touches ? e.touches[0].clientY : e.clientY;
  state.dragStart = { x: clientX, y: clientY };

  showLoupe(clientX, clientY, corner);

  document.addEventListener('pointermove', handlePointerMove);
  document.addEventListener('pointerup', handlePointerUp);
  document.addEventListener('pointercancel', handlePointerUp);
  els.workspace.style.touchAction = 'none';
}

function handlePointerMove(e) {
  if (!state.isDragging || !state.dragCorner) return;

  e.preventDefault();
  const clientX = e.touches ? e.touches[0].clientX : e.clientX;
  const clientY = e.touches ? e.touches[0].clientY : e.clientY;

  // Constrain to image frame bounds
  const frameRect = els.imageFrame.getBoundingClientRect();
  const padding = 10; // Small padding from frame edges
  const constrainedX = clamp(clientX, frameRect.left + padding, frameRect.right - padding);
  const constrainedY = clamp(clientY, frameRect.top + padding, frameRect.bottom - padding);

  // Update handle position
  const handle = $(`.corner-handle[data-corner="${state.dragCorner}"]`, els.cornerLayer);
  handle.style.left = `${constrainedX}px`;
  handle.style.top = `${constrainedY}px`;

  // Update loupe position
  updateLoupePosition(constrainedX, constrainedY);

  // Update quad outline in real-time
  const corners = getCurrentCorners();
  updateQuadOutline(corners);
}

function handlePointerUp(e) {
  if (!state.isDragging) return;

  state.isDragging = false;
  const corner = state.dragCorner;
  state.dragCorner = null;

  const handle = $(`.corner-handle[data-corner="${corner}"]`, els.cornerLayer);
  handle.classList.remove('dragging');

  hideLoupe();

  document.removeEventListener('pointermove', handlePointerMove);
  document.removeEventListener('pointerup', handlePointerUp);
  document.removeEventListener('pointercancel', handlePointerUp);
  els.workspace.style.touchAction = '';

  savePageState();
}

function showLoupe(clientX, clientY, corner) {
  const loupe = els.loupe;
  const canvas = els.loupeCanvas;
  const ctx = canvas.getContext('2d');

  // Calculate source coordinates under the finger
  const sourceX = (clientX - state.imageOffset.x) / state.imageScale;
  const sourceY = (clientY - state.imageOffset.y) / state.imageScale;

  // Draw magnified region
  const radius = LOUPE_DIAMETER / 2;
  const sourceRadius = radius / LOUPE_SCALE;

  canvas.width = LOUPE_DIAMETER;
  canvas.height = LOUPE_DIAMETER;

  ctx.save();
  ctx.beginPath();
  ctx.arc(radius, radius, radius, 0, Math.PI * 2);
  ctx.clip();

  ctx.drawImage(
    state.sourceImage,
    sourceX - sourceRadius, sourceY - sourceRadius,
    sourceRadius * 2, sourceRadius * 2,
    0, 0, LOUPE_DIAMETER, LOUPE_DIAMETER
  );

  // Draw crosshair at center
  ctx.strokeStyle = 'rgba(0,0,0,0.5)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(radius, 0);
  ctx.lineTo(radius, LOUPE_DIAMETER);
  ctx.moveTo(0, radius);
  ctx.lineTo(LOUPE_DIAMETER, radius);
  ctx.stroke();

  ctx.restore();

  // Position loupe above finger
  loupe.style.left = `${clientX}px`;
  loupe.style.top = `${clientY}px`;
  loupe.style.display = 'block';
}

function updateLoupePosition(clientX, clientY) {
  const loupe = els.loupe;
  const canvas = els.loupeCanvas;
  const ctx = canvas.getContext('2d');

  const sourceX = (clientX - state.imageOffset.x) / state.imageScale;
  const sourceY = (clientY - state.imageOffset.y) / state.imageScale;

  const radius = LOUPE_DIAMETER / 2;
  const sourceRadius = radius / LOUPE_SCALE;

  ctx.save();
  ctx.beginPath();
  ctx.arc(radius, radius, radius, 0, Math.PI * 2);
  ctx.clip();

  ctx.drawImage(
    state.sourceImage,
    sourceX - sourceRadius, sourceY - sourceRadius,
    sourceRadius * 2, sourceRadius * 2,
    0, 0, LOUPE_DIAMETER, LOUPE_DIAMETER
  );

  ctx.strokeStyle = 'rgba(0,0,0,0.5)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(radius, 0);
  ctx.lineTo(radius, LOUPE_DIAMETER);
  ctx.moveTo(0, radius);
  ctx.lineTo(LOUPE_DIAMETER, radius);
  ctx.stroke();

  ctx.restore();

  loupe.style.left = `${clientX}px`;
  loupe.style.top = `${clientY}px`;
}

function hideLoupe() {
  els.loupe.style.display = 'none';
}

// ============================================================================
// AUTO-DETECT EDGES (Canny + Contour Approximation)
// ============================================================================

async function autoDetectEdges() {
  if (!state.sourceImage) return;

  showToast('Detecting edges...');
  els.btnAutodetect.disabled = true;

  try {
    // Downsample for faster processing
    const scale = Math.min(1, AUTO_DETECT_DOWNSAMPLE / Math.max(state.sourceWidth, state.sourceHeight));
    const dw = Math.round(state.sourceWidth * scale);
    const dh = Math.round(state.sourceHeight * scale);

    const tempCanvas = document.createElement('canvas');
    tempCanvas.width = dw;
    tempCanvas.height = dh;
    const tempCtx = tempCanvas.getContext('2d');
    tempCtx.drawImage(state.sourceImage, 0, 0, dw, dh);

    const imageData = tempCtx.getImageData(0, 0, dw, dh);
    const edges = cannyEdgeDetection(imageData);
    const contours = findContours(edges, dw, dh);
    const quad = findDocumentQuad(contours, dw, dh);

    if (quad) {
      // Scale back to original coordinates
      const corners = {
        tl: { x: quad[0].x / scale, y: quad[0].y / scale },
        tr: { x: quad[1].x / scale, y: quad[1].y / scale },
        br: { x: quad[2].x / scale, y: quad[2].y / scale },
        bl: { x: quad[3].x / scale, y: quad[3].y / scale }
      };
      setCurrentCorners(corners);
      state.lastAutoCorners = { ...corners };
      showToast('Edges detected');
    } else {
      showToast('Could not detect document. Try manual adjustment.');
    }
  } catch (e) {
    console.error('Auto-detect failed:', e);
    showToast('Auto-detect failed');
  } finally {
    els.btnAutodetect.disabled = false;
  }
}

function cannyEdgeDetection(imageData) {
  const { data, width, height } = imageData;
  const gray = new Float32Array(width * height);

  // Convert to grayscale
  for (let i = 0, j = 0; i < data.length; i += 4, j++) {
    gray[j] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  }

  // Gaussian blur (3x3 kernel)
  const blurred = gaussianBlur(gray, width, height, 1.4);

  // Sobel gradients
  const { magnitude, direction } = sobelGradients(blurred, width, height);

  // Non-maximum suppression
  const suppressed = nonMaxSuppression(magnitude, direction, width, height);

  // Double threshold
  const highThreshold = 0.15 * 255;
  const lowThreshold = 0.05 * 255;
  const edges = doubleThreshold(suppressed, width, height, lowThreshold, highThreshold);

  // Edge tracking by hysteresis
  return hysteresis(edges, width, height);
}

function gaussianBlur(src, width, height, sigma) {
  const kernelSize = 3;
  const kernel = [];
  let sum = 0;
  for (let x = -1; x <= 1; x++) {
    for (let y = -1; y <= 1; y++) {
      const val = Math.exp(-(x * x + y * y) / (2 * sigma * sigma));
      kernel.push(val);
      sum += val;
    }
  }
  kernel.forEach((v, i) => kernel[i] = v / sum);

  const dst = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let val = 0;
      let ki = 0;
      for (let ky = -1; ky <= 1; ky++) {
        for (let kx = -1; kx <= 1; kx++) {
          const px = clamp(x + kx, 0, width - 1);
          const py = clamp(y + ky, 0, height - 1);
          val += src[py * width + px] * kernel[ki++];
        }
      }
      dst[y * width + x] = val;
    }
  }
  return dst;
}

function sobelGradients(src, width, height) {
  const magnitude = new Float32Array(width * height);
  const direction = new Float32Array(width * height);

  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const gx =
        -src[(y - 1) * width + (x - 1)] + src[(y - 1) * width + (x + 1)] +
        -2 * src[y * width + (x - 1)] + 2 * src[y * width + (x + 1)] +
        -src[(y + 1) * width + (x - 1)] + src[(y + 1) * width + (x + 1)];

      const gy =
        -src[(y - 1) * width + (x - 1)] - 2 * src[(y - 1) * width + x] - src[(y - 1) * width + (x + 1)] +
        src[(y + 1) * width + (x - 1)] + 2 * src[(y + 1) * width + x] + src[(y + 1) * width + (x + 1)];

      const mag = Math.sqrt(gx * gx + gy * gy);
      const dir = Math.atan2(gy, gx);

      magnitude[y * width + x] = mag;
      direction[y * width + x] = dir;
    }
  }
  return { magnitude, direction };
}

function nonMaxSuppression(magnitude, direction, width, height) {
  const suppressed = new Float32Array(width * height);

  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const angle = direction[y * width + x] * 180 / Math.PI;
      const mag = magnitude[y * width + x];

      let n1 = 0, n2 = 0;

      // Angle quantization
      if ((angle >= -22.5 && angle < 22.5) || (angle >= 157.5) || (angle < -157.5)) {
        // 0 degrees - horizontal edges
        n1 = magnitude[y * width + (x - 1)];
        n2 = magnitude[y * width + (x + 1)];
      } else if ((angle >= 22.5 && angle < 67.5) || (angle >= -157.5 && angle < -112.5)) {
        // 45 degrees
        n1 = magnitude[(y - 1) * width + (x + 1)];
        n2 = magnitude[(y + 1) * width + (x - 1)];
      } else if ((angle >= 67.5 && angle < 112.5) || (angle >= -112.5 && angle < -67.5)) {
        // 90 degrees - vertical edges
        n1 = magnitude[(y - 1) * width + x];
        n2 = magnitude[(y + 1) * width + x];
      } else {
        // 135 degrees
        n1 = magnitude[(y - 1) * width + (x - 1)];
        n2 = magnitude[(y + 1) * width + (x + 1)];
      }

      suppressed[y * width + x] = (mag >= n1 && mag >= n2) ? mag : 0;
    }
  }
  return suppressed;
}

function doubleThreshold(src, width, height, low, high) {
  const edges = new Uint8Array(width * height);
  for (let i = 0; i < src.length; i++) {
    if (src[i] >= high) edges[i] = 2; // Strong edge
    else if (src[i] >= low) edges[i] = 1; // Weak edge
    else edges[i] = 0;
  }
  return edges;
}

function hysteresis(edges, width, height) {
  const result = new Uint8Array(edges);
  const stack = [];

  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const idx = y * width + x;
      if (edges[idx] === 2) {
        stack.push(idx);
      }
    }
  }

  while (stack.length) {
    const idx = stack.pop();
    const x = idx % width;
    const y = Math.floor(idx / width);

    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = x + dx;
        const ny = y + dy;
        const nidx = ny * width + nx;
        if (edges[nidx] === 1) {
          result[nidx] = 2;
          stack.push(nidx);
        }
      }
    }
  }

  // Convert to binary
  for (let i = 0; i < result.length; i++) {
    result[i] = result[i] === 2 ? 255 : 0;
  }
  return result;
}

function findContours(edges, width, height) {
  const visited = new Uint8Array(width * height);
  const contours = [];

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if (edges[idx] === 255 && !visited[idx]) {
        const contour = traceContour(edges, visited, width, height, x, y);
        if (contour.length > 20) { // Filter small contours
          contours.push(contour);
        }
      }
    }
  }
  return contours;
}

function traceContour(edges, visited, width, height, startX, startY) {
  const contour = [];
  const directions = [
    [1, 0], [1, -1], [0, -1], [-1, -1],
    [-1, 0], [-1, 1], [0, 1], [1, 1]
  ];

  let x = startX;
  let y = startY;
  let dir = 0;

  do {
    const idx = y * width + x;
    visited[idx] = 1;
    contour.push({ x, y });

    // Find next edge pixel
    let found = false;
    for (let i = 0; i < 8; i++) {
      const ndir = (dir + i) % 8;
      const nx = x + directions[ndir][0];
      const ny = y + directions[ndir][1];
      if (nx >= 0 && nx < width && ny >= 0 && ny < height) {
        const nidx = ny * width + nx;
        if (edges[nidx] === 255 && !visited[nidx]) {
          x = nx;
          y = ny;
          dir = (ndir + 4) % 8; // Opposite direction
          found = true;
          break;
        }
      }
    }
    if (!found) break;
  } while (!(x === startX && y === startY));

  return contour;
}

function findDocumentQuad(contours, width, height) {
  let bestQuad = null;
  let bestScore = 0;

  for (const contour of contours) {
    // Approximate polygon
    const approx = approximatePolygon(contour, 0.02);
    if (approx.length !== 4) continue;

    // Check if convex and roughly rectangular
    if (!isConvex(approx)) continue;

    // Calculate area
    const area = polygonArea(approx);
    const imageArea = width * height;
    const areaRatio = area / imageArea;

    // Document should be reasonably large but not the whole image
    if (areaRatio < 0.1 || areaRatio > 0.95) continue;

    // Score based on rectangularity and size
    const rectangularity = calculateRectangularity(approx);
    const score = rectangularity * Math.sqrt(areaRatio);

    if (score > bestScore) {
      bestScore = score;
      bestQuad = orderCorners(approx);
    }
  }

  return bestQuad;
}

function approximatePolygon(contour, epsilon) {
  // Ramer-Douglas-Peucker algorithm
  function perpendicularDistance(point, lineStart, lineEnd) {
    const dx = lineEnd.x - lineStart.x;
    const dy = lineEnd.y - lineStart.y;
    if (dx === 0 && dy === 0) return distance(point, lineStart);
    const t = ((point.x - lineStart.x) * dx + (point.y - lineStart.y) * dy) / (dx * dx + dy * dy);
    const projX = lineStart.x + t * dx;
    const projY = lineStart.y + t * dy;
    return distance(point, { x: projX, y: projY });
  }

  function simplify(points, start, end, epsilon, result) {
    let maxDist = 0;
    let index = -1;
    for (let i = start + 1; i < end; i++) {
      const dist = perpendicularDistance(points[i], points[start], points[end]);
      if (dist > maxDist) {
        maxDist = dist;
        index = i;
      }
    }
    if (maxDist > epsilon) {
      simplify(points, start, index, epsilon, result);
      result.push(points[index]);
      simplify(points, index, end, epsilon, result);
    }
  }

  if (contour.length < 3) return contour;

  const epsilonAbs = epsilon * Math.max(
    Math.max(...contour.map(p => p.x)) - Math.min(...contour.map(p => p.x)),
    Math.max(...contour.map(p => p.y)) - Math.min(...contour.map(p => p.y))
  );

  const result = [contour[0]];
  simplify(contour, 0, contour.length - 1, epsilonAbs, result);
  result.push(contour[contour.length - 1]);

  return result;
}

function isConvex(polygon) {
  if (polygon.length < 4) return false;
  let sign = 0;
  for (let i = 0; i < polygon.length; i++) {
    const p0 = polygon[i];
    const p1 = polygon[(i + 1) % polygon.length];
    const p2 = polygon[(i + 2) % polygon.length];
    const cross = (p1.x - p0.x) * (p2.y - p1.y) - (p1.y - p0.y) * (p2.x - p1.x);
    if (cross !== 0) {
      if (sign === 0) sign = cross > 0 ? 1 : -1;
      else if ((cross > 0) !== (sign > 0)) return false;
    }
  }
  return true;
}

function polygonArea(polygon) {
  let area = 0;
  for (let i = 0; i < polygon.length; i++) {
    const j = (i + 1) % polygon.length;
    area += polygon[i].x * polygon[j].y - polygon[j].x * polygon[i].y;
  }
  return Math.abs(area) / 2;
}

function calculateRectangularity(polygon) {
  // Calculate how close to a rectangle (90 degree angles)
  let angleScore = 0;
  for (let i = 0; i < 4; i++) {
    const p0 = polygon[i];
    const p1 = polygon[(i + 1) % 4];
    const p2 = polygon[(i + 2) % 4];
    const v1 = { x: p1.x - p0.x, y: p1.y - p0.y };
    const v2 = { x: p2.x - p1.x, y: p2.y - p1.y };
    const dot = v1.x * v2.x + v1.y * v2.y;
    const mag1 = Math.sqrt(v1.x * v1.x + v1.y * v1.y);
    const mag2 = Math.sqrt(v2.x * v2.x + v2.y * v2.y);
    const cosAngle = dot / (mag1 * mag2);
    const angle = Math.acos(clamp(cosAngle, -1, 1));
    angleScore += 1 - Math.abs(angle - Math.PI / 2) / (Math.PI / 2);
  }
  return angleScore / 4;
}

function orderCorners(points) {
  // Order as tl, tr, br, bl
  const center = {
    x: points.reduce((sum, p) => sum + p.x, 0) / 4,
    y: points.reduce((sum, p) => sum + p.y, 0) / 4
  };

  const sorted = points.map(p => ({
    ...p,
    angle: Math.atan2(p.y - center.y, p.x - center.x)
  })).sort((a, b) => a.angle - b.angle);

  // Find top-left (most negative x and y relative to center)
  let tlIndex = 0;
  for (let i = 1; i < 4; i++) {
    if (sorted[i].x < sorted[tlIndex].x && sorted[i].y < sorted[tlIndex].y) {
      tlIndex = i;
    }
  }

  // Reorder starting from tl
  const ordered = [];
  for (let i = 0; i < 4; i++) {
    ordered.push(sorted[(tlIndex + i) % 4]);
  }

  return ordered;
}

// ============================================================================
// PERSPECTIVE CORRECTION (Homography)
// ============================================================================

function computeHomography(src, dst) {
  // Direct Linear Transform (DLT) for homography
  // src and dst are arrays of 4 points {x, y}
  const A = [];
  for (let i = 0; i < 4; i++) {
    const x = src[i].x;
    const y = src[i].y;
    const u = dst[i].x;
    const v = dst[i].y;
    A.push([-x, -y, -1, 0, 0, 0, u * x, u * y, u]);
    A.push([0, 0, 0, -x, -y, -1, v * x, v * y, v]);
  }

  // Solve using SVD (simplified - using Gaussian elimination for 8x9)
  // We solve Ah = 0 with constraint h[8] = 1
  const M = A.map(row => row.slice(0, 8));
  const b = A.map(row => -row[8]);

  // Gaussian elimination
  const n = 8;
  for (let i = 0; i < n; i++) {
    // Find pivot
    let maxRow = i;
    for (let r = i + 1; r < n; r++) {
      if (Math.abs(M[r][i]) > Math.abs(M[maxRow][i])) maxRow = r;
    }
    if (Math.abs(M[maxRow][i]) < 1e-10) return null;
    if (maxRow !== i) {
      [M[i], M[maxRow]] = [M[maxRow], M[i]];
      [b[i], b[maxRow]] = [b[maxRow], b[i]];
    }
    // Normalize
    const pivot = M[i][i];
    for (let c = i; c < n; c++) M[i][c] /= pivot;
    b[i] /= pivot;
    // Eliminate
    for (let r = 0; r < n; r++) {
      if (r === i) continue;
      const factor = M[r][i];
      for (let c = i; c < n; c++) M[r][c] -= factor * M[i][c];
      b[r] -= factor * b[i];
    }
  }

  const h = [...b, 1];
  return [
    [h[0], h[1], h[2]],
    [h[3], h[4], h[5]],
    [h[6], h[7], h[8]]
  ];
}

function applyHomography(ctx, image, H, destWidth, destHeight) {
  // Inverse mapping: for each destination pixel, find source pixel
  const srcW = image.width;
  const srcH = image.height;

  const destData = ctx.createImageData(destWidth, destHeight);
  const destPixels = destData.data;

  // Precompute inverse homography
  const Hinv = invertMatrix3x3(H);
  if (!Hinv) return false;

  for (let y = 0; y < destHeight; y++) {
    for (let x = 0; x < destWidth; x++) {
      // Apply inverse homography
      const w = Hinv[2][0] * x + Hinv[2][1] * y + Hinv[2][2];
      if (Math.abs(w) < 1e-10) continue;
      const sx = (Hinv[0][0] * x + Hinv[0][1] * y + Hinv[0][2]) / w;
      const sy = (Hinv[1][0] * x + Hinv[1][1] * y + Hinv[1][2]) / w;

      if (sx >= 0 && sx < srcW - 1 && sy >= 0 && sy < srcH - 1) {
        // Bilinear interpolation
        const x0 = Math.floor(sx);
        const y0 = Math.floor(sy);
        const x1 = x0 + 1;
        const y1 = y0 + 1;
        const dx = sx - x0;
        const dy = sy - y0;

        const idx = (y * destWidth + x) * 4;

        // Sample 4 pixels
        const getPixel = (px, py) => {
          const i = (py * srcW + px) * 4;
          return {
            r: image.data[i],
            g: image.data[i + 1],
            b: image.data[i + 2],
            a: image.data[i + 3]
          };
        };

        // We need source image data - draw to temp canvas first
      }
    }
  }

  // Fallback: use canvas drawImage with transform (simpler but less accurate)
  return false;
}

function invertMatrix3x3(m) {
  const a = m[0][0], b = m[0][1], c = m[0][2];
  const d = m[1][0], e = m[1][1], f = m[1][2];
  const g = m[2][0], h = m[2][1], i = m[2][2];

  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  if (Math.abs(det) < 1e-10) return null;

  const invDet = 1 / det;
  return [
    [(e * i - f * h) * invDet, (c * h - b * i) * invDet, (b * f - c * e) * invDet],
    [(f * g - d * i) * invDet, (a * i - c * g) * invDet, (c * d - a * f) * invDet],
    [(d * h - e * g) * invDet, (b * g - a * h) * invDet, (a * e - b * d) * invDet]
  ];
}

async function straightenAndScan() {
  if (!state.sourceImage || state.pages.length === 0) return;

  setAppState('scanning');
  showToast('Processing...');
  els.btnScan.disabled = true;

  try {
    const page = state.pages[state.currentPageIndex];
    const corners = getCurrentCorners();

    // Calculate output dimensions from corner distances
    const widthTop = distance(corners.tl, corners.tr);
    const widthBottom = distance(corners.bl, corners.br);
    const heightLeft = distance(corners.tl, corners.bl);
    const heightRight = distance(corners.tr, corners.br);

    const outWidth = Math.round(Math.max(widthTop, widthBottom));
    const outHeight = Math.round(Math.max(heightLeft, heightRight));

    // Destination points (rectangle)
    const dst = [
      { x: 0, y: 0 },
      { x: outWidth, y: 0 },
      { x: outWidth, y: outHeight },
      { x: 0, y: outHeight }
    ];

    const src = [corners.tl, corners.tr, corners.br, corners.bl];

    // Compute homography
    const H = computeHomography(src, dst);
    if (!H) throw new Error('Homography computation failed');

    // Create output canvas
    const outputCanvas = document.createElement('canvas');
    outputCanvas.width = outWidth;
    outputCanvas.height = outHeight;
    const outputCtx = outputCanvas.getContext('2d');

    // Draw source image to temp canvas for pixel access
    const tempCanvas = document.createElement('canvas');
    tempCanvas.width = state.sourceWidth;
    tempCanvas.height = state.sourceHeight;
    const tempCtx = tempCanvas.getContext('2d');
    tempCtx.drawImage(state.sourceImage, 0, 0);
    const srcData = tempCtx.getImageData(0, 0, state.sourceWidth, state.sourceHeight);

    // Apply perspective transform with bilinear interpolation
    const Hinv = invertMatrix3x3(H);
    const destData = outputCtx.createImageData(outWidth, outHeight);
    const destPixels = destData.data;
    const srcPixels = srcData.data;
    const srcW = state.sourceWidth;
    const srcH = state.sourceHeight;

    for (let y = 0; y < outHeight; y++) {
      for (let x = 0; x < outWidth; x++) {
        const w = Hinv[2][0] * x + Hinv[2][1] * y + Hinv[2][2];
        if (Math.abs(w) < 1e-10) continue;
        const sx = (Hinv[0][0] * x + Hinv[0][1] * y + Hinv[0][2]) / w;
        const sy = (Hinv[1][0] * x + Hinv[1][1] * y + Hinv[1][2]) / w;

        if (sx >= 0 && sx < srcW - 1 && sy >= 0 && sy < srcH - 1) {
          const x0 = Math.floor(sx);
          const y0 = Math.floor(sy);
          const x1 = x0 + 1;
          const y1 = y0 + 1;
          const dx = sx - x0;
          const dy = sy - y0;

          const idx = (y * outWidth + x) * 4;

          // Bilinear interpolation
          const i00 = (y0 * srcW + x0) * 4;
          const i10 = (y0 * srcW + x1) * 4;
          const i01 = (y1 * srcW + x0) * 4;
          const i11 = (y1 * srcW + x1) * 4;

          for (let c = 0; c < 3; c++) {
            const v00 = srcPixels[i00 + c];
            const v10 = srcPixels[i10 + c];
            const v01 = srcPixels[i01 + c];
            const v11 = srcPixels[i11 + c];

            const v0 = v00 + (v10 - v00) * dx;
            const v1 = v01 + (v11 - v01) * dx;
            const v = v0 + (v1 - v0) * dy;

            destPixels[idx + c] = Math.round(clamp(v, 0, 255));
          }
          destPixels[idx + 3] = 255;
        }
      }
    }

    outputCtx.putImageData(destData, 0, 0);

    // Apply current filter
    applyFilter(outputCanvas, page.filter, page.contrast, page.brightness);

    // Convert to blob
    const blob = await new Promise(resolve => outputCanvas.toBlob(resolve, 'image/jpeg', 0.95));
    page.correctedBlob = blob;
    page.correctedUrl = URL.createObjectURL(blob);
    page.corners = { ...corners };
    page.filter = state.currentFilter;
    page.contrast = state.contrast;
    page.brightness = state.brightness;

    // Update filmstrip thumbnail
    updateFilmstrip();

    // Show filter strip
    els.filterStrip.classList.add('visible');
    els.filterStrip.setAttribute('aria-hidden', 'false');

    setAppState('editing');
    showToast('Scan complete');
  } catch (e) {
    console.error('Scan failed:', e);
    showToast('Scan failed. Please try again.');
    setAppState('editing');
  } finally {
    els.btnScan.disabled = false;
  }
}

function applyFilter(canvas, filter, contrast, brightness) {
  const ctx = canvas.getContext('2d');
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const data = imageData.data;

  switch (filter) {
    case 'enhanced':
      // Enhanced color: boost saturation and contrast
      for (let i = 0; i < data.length; i += 4) {
        // Contrast
        for (let c = 0; c < 3; c++) {
          data[i + c] = clamp((data[i + c] - 128) * contrast + 128, 0, 255);
        }
        // Brightness
        for (let c = 0; c < 3; c++) {
          data[i + c] = clamp(data[i + c] * brightness, 0, 255);
        }
        // Saturation boost
        const r = data[i], g = data[i + 1], b = data[i + 2];
        const gray = 0.299 * r + 0.587 * g + 0.114 * b;
        const sat = 1.4; // 40% saturation boost
        data[i] = clamp(gray + (r - gray) * sat, 0, 255);
        data[i + 1] = clamp(gray + (g - gray) * sat, 0, 255);
        data[i + 2] = clamp(gray + (b - gray) * sat, 0, 255);
      }
      break;

    case 'bw':
      // Clean B&W Scan: adaptive threshold (Otsu-like)
      // First convert to grayscale with contrast/brightness
      const grayData = new Uint8Array(canvas.width * canvas.height);
      for (let i = 0, j = 0; i < data.length; i += 4, j++) {
        let gray = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
        gray = clamp((gray - 128) * contrast + 128, 0, 255);
        gray = clamp(gray * brightness, 0, 255);
        grayData[j] = gray;
      }

      // Otsu's threshold
      const threshold = otsuThreshold(grayData);

      // Apply threshold with slight blur for clean text
      for (let i = 0, j = 0; i < data.length; i += 4, j++) {
        const val = grayData[j] > threshold ? 255 : 0;
        data[i] = data[i + 1] = data[i + 2] = val;
        data[i + 3] = 255;
      }
      break;

    case 'original':
    default:
      // Just contrast and brightness
      for (let i = 0; i < data.length; i += 4) {
        for (let c = 0; c < 3; c++) {
          data[i + c] = clamp((data[i + c] - 128) * contrast + 128, 0, 255);
          data[i + c] = clamp(data[i + c] * brightness, 0, 255);
        }
      }
      break;
  }

  ctx.putImageData(imageData, 0, 0);
}

function otsuThreshold(grayData) {
  const hist = new Array(256).fill(0);
  for (const v of grayData) hist[v]++;

  const total = grayData.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];

  let sumB = 0;
  let wB = 0;
  let maxVar = 0;
  let threshold = 128;

  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;

    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const varBetween = wB * wF * (mB - mF) * (mB - mF);

    if (varBetween > maxVar) {
      maxVar = varBetween;
      threshold = t;
    }
  }
  return threshold;
}

// ============================================================================
// FILTER UI
// ============================================================================

function updateFilterUI() {
  // Update filter mode buttons
  $$('.filter-mode', els.filterStrip).forEach(btn => {
    const isActive = btn.dataset.filter === state.currentFilter;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-selected', isActive);
  });

  // Update sliders
  els.sliderContrast.value = state.contrast;
  els.sliderBrightness.value = state.brightness;
  els.contrastValue.value = state.contrast.toFixed(2);
  els.brightnessValue.value = state.brightness.toFixed(2);
}

function setFilter(filter) {
  state.currentFilter = filter;
  setFilterState(filter);
  const page = state.pages[state.currentPageIndex];
  if (page && page.correctedBlob) {
    // Re-apply filter to corrected image
    reapplyFilterToPage(page);
  }
  updateFilterUI();
  savePageState();
}

function setContrast(value) {
  state.contrast = value;
  const page = state.pages[state.currentPageIndex];
  if (page && page.correctedBlob) {
    reapplyFilterToPage(page);
  }
  els.contrastValue.value = value.toFixed(2);
  savePageState();
}

function setBrightness(value) {
  state.brightness = value;
  const page = state.pages[state.currentPageIndex];
  if (page && page.correctedBlob) {
    reapplyFilterToPage(page);
  }
  els.brightnessValue.value = value.toFixed(2);
  savePageState();
}

async function reapplyFilterToPage(page) {
  if (!page.correctedBlob) return;

  const bitmap = await createImageBitmap(page.correctedBlob);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();

  applyFilter(canvas, state.currentFilter, state.contrast, state.brightness);

  const newBlob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.95));
  if (page.correctedUrl) URL.revokeObjectURL(page.correctedUrl);
  page.correctedBlob = newBlob;
  page.correctedUrl = URL.createObjectURL(newBlob);
  page.filter = state.currentFilter;
  page.contrast = state.contrast;
  page.brightness = state.brightness;

  // Update filmstrip thumbnail
  updateFilmstripThumbnail(state.currentPageIndex);
}

function updateFilmstripThumbnail(index) {
  const page = state.pages[index];
  if (!page || !page.correctedUrl) return;

  const item = $(`#filmstrip-list .filmstrip-item[data-index="${index}"]`, els.filmstrip);
  if (item) {
    const img = $('img', item);
    if (img) img.src = page.correctedUrl;
  }
}

// ============================================================================
// FILMSTRIP / MULTI-PAGE MANAGEMENT
// ============================================================================

function updateFilmstrip() {
  const list = els.filmstripList;
  list.innerHTML = '';

  state.pages.forEach((page, index) => {
    const item = document.createElement('div');
    item.className = 'filmstrip-item' + (index === state.currentPageIndex ? ' active' : '');
    item.dataset.index = index;
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', index === state.currentPageIndex);
    item.setAttribute('tabindex', '0');

    if (page.correctedUrl) {
      const img = document.createElement('img');
      img.src = page.correctedUrl;
      img.alt = `Page ${index + 1}`;
      item.appendChild(img);
    } else {
      // Placeholder for unscanned pages
      const placeholder = document.createElement('div');
      placeholder.style.cssText = 'width:100%;height:100%;display:flex;align-items:center;justify-content:center;color:var(--text-muted);font-size:11px;';
      placeholder.textContent = 'Pending';
      item.appendChild(placeholder);
    }

    const pageNum = document.createElement('div');
    pageNum.className = 'page-number';
    pageNum.textContent = index + 1;
    item.appendChild(pageNum);

    const deleteBtn = document.createElement('button');
    deleteBtn.className = 'delete-btn';
    deleteBtn.setAttribute('aria-label', `Delete page ${index + 1}`);
    deleteBtn.innerHTML = '<svg viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>';
    deleteBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      deletePage(index);
    });
    item.appendChild(deleteBtn);

    item.addEventListener('click', () => {
      if (page.correctedUrl) {
        // Re-open scanned page for re-editing
        reopenPageForEditing(index);
      } else {
        // Switch to unscanned page
        showPage(index);
      }
    });

    item.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        item.click();
      }
    });

    // Drag and drop
    item.draggable = true;
    item.addEventListener('dragstart', handleDragStart);
    item.addEventListener('dragend', handleDragEnd);
    item.addEventListener('dragover', handleDragOver);
    item.addEventListener('drop', handleDrop);

    list.appendChild(item);
  });

  // Add "add page" button
  const addBtn = document.createElement('button');
  addBtn.className = 'filmstrip-add';
  addBtn.setAttribute('aria-label', 'Add another page');
  addBtn.innerHTML = '<svg viewBox="0 0 24 24"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg><span>Add Page</span>';
  addBtn.addEventListener('click', () => {
    // Show primary actions again for adding new page
    els.bottomControls.style.display = 'flex';
    els.filterStrip.classList.remove('visible');
    els.filterStrip.setAttribute('aria-hidden', 'true');
    setAppState('idle');
    els.emptyState.style.display = 'flex';
    els.sourceCanvas.style.display = 'none';
    els.cornerLayer.style.display = 'none';
  });
  list.appendChild(addBtn);

  // Show filmstrip if multiple pages or any scanned
  const hasScanned = state.pages.some(p => p.correctedBlob);
  if (state.pages.length > 1 || hasScanned) {
    els.filmstrip.classList.add('visible');
    els.filmstrip.setAttribute('aria-hidden', 'false');
  }
}

function updateFilmstripSelection() {
  $$('.filmstrip-item', els.filmstripList).forEach((item, index) => {
    const isActive = index === state.currentPageIndex;
    item.classList.toggle('active', isActive);
    item.setAttribute('aria-selected', isActive);
  });
}

function deletePage(index) {
  if (state.pages.length <= 1) {
    showToast('Cannot delete the only page');
    return;
  }

  const page = state.pages[index];
  if (page.correctedUrl) URL.revokeObjectURL(page.correctedUrl);

  state.pages.splice(index, 1);

  if (state.currentPageIndex >= state.pages.length) {
    state.currentPageIndex = state.pages.length - 1;
  }

  if (state.pages.length > 0) {
    showPage(state.currentPageIndex);
  } else {
    resetToIdle();
  }

  updateFilmstrip();
  updateUIForPages();
  saveState();
  showToast('Page deleted');
}

function reopenPageForEditing(index) {
  const page = state.pages[index];
  if (!page.correctedBlob) return;

  // Load corrected image as new source for re-editing
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onload = () => {
    // Replace the page's source with corrected version for re-editing
    page.img = img;
    page.src = img.src;
    state.sourceWidth = img.width;
    state.sourceHeight = img.height;
    state.sourceImage = img;

    // Reset corners to full image bounds
    const corners = getDefaultCorners(img.width, img.height);
    state.lastAutoCorners = { ...corners };
    updateCornerHandles(corners);

    drawSourceImage();

    state.currentPageIndex = index;
    state.currentFilter = page.filter;
    state.contrast = page.contrast;
    state.brightness = page.brightness;
    updateFilterUI();

    // Hide filmstrip and filter strip, show editing UI
    els.filmstrip.classList.remove('visible');
    els.filmstrip.setAttribute('aria-hidden', 'true');
    els.filterStrip.classList.remove('visible');
    els.filterStrip.setAttribute('aria-hidden', 'true');
    els.bottomControls.style.display = 'flex';
    setAppState('editing');

    saveState();
  };
  img.src = page.correctedUrl;
}

function handleDragStart(e) {
  e.target.classList.add('dragging');
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', e.target.dataset.index);
}

function handleDragEnd(e) {
  e.target.classList.remove('dragging');
  $$('.filmstrip-item', els.filmstripList).forEach(item => item.classList.remove('drag-over'));
}

function handleDragOver(e) {
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  const target = e.target.closest('.filmstrip-item');
  if (target && !target.classList.contains('filmstrip-add')) {
    $$('.filmstrip-item', els.filmstripList).forEach(item => item.classList.remove('drag-over'));
    target.classList.add('drag-over');
  }
}

function handleDrop(e) {
  e.preventDefault();
  const fromIndex = parseInt(e.dataTransfer.getData('text/plain'), 10);
  const target = e.target.closest('.filmstrip-item');
  if (!target || target.classList.contains('filmstrip-add')) return;

  const toIndex = parseInt(target.dataset.index, 10);
  if (fromIndex === toIndex) return;

  // Move page in array
  const [page] = state.pages.splice(fromIndex, 1);
  state.pages.splice(toIndex, 0, page);

  // Update current page index
  if (state.currentPageIndex === fromIndex) {
    state.currentPageIndex = toIndex;
  } else if (fromIndex < state.currentPageIndex && toIndex >= state.currentPageIndex) {
    state.currentPageIndex--;
  } else if (fromIndex > state.currentPageIndex && toIndex <= state.currentPageIndex) {
    state.currentPageIndex++;
  }

  updateFilmstrip();
  updateFilmstripSelection();
  saveState();
  showToast('Pages reordered');
}

// ============================================================================
// EXPORT FUNCTIONALITY
// ============================================================================

async function exportAsPDF() {
  if (state.pages.length === 0) return;

  showToast('Generating PDF...');
  els.exportPanel.classList.remove('visible');
  els.exportPanel.setAttribute('aria-hidden', 'true');

  try {
    // Dynamic import of pdf-lib
    const { PDFDocument, rgb } = await import('https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/+esm');

    const pdfDoc = await PDFDocument.create();

    for (const page of state.pages) {
      if (!page.correctedBlob) continue;

      const imageBytes = await page.correctedBlob.arrayBuffer();
      let pdfImage;
      if (page.correctedBlob.type === 'image/png') {
        pdfImage = await pdfDoc.embedPng(imageBytes);
      } else {
        pdfImage = await pdfDoc.embedJpg(imageBytes);
      }

      const pdfPage = pdfDoc.addPage([pdfImage.width, pdfImage.height]);
      pdfPage.drawImage(pdfImage, {
        x: 0,
        y: 0,
        width: pdfImage.width,
        height: pdfImage.height
      });
    }

    const pdfBytes = await pdfDoc.save();
    const blob = new Blob([pdfBytes], { type: 'application/pdf' });
    downloadBlob(blob, 'document.pdf');
    showToast('PDF downloaded');
  } catch (e) {
    console.error('PDF export failed:', e);
    showToast('PDF export failed. Try downloading as images.');
  }
}

async function exportAsZIP() {
  if (state.pages.length === 0) return;

  showToast('Creating ZIP...');
  els.exportPanel.classList.remove('visible');
  els.exportPanel.setAttribute('aria-hidden', 'true');

  try {
    // Dynamic import of JSZip
    const JSZip = (await import('https://cdn.jsdelivr.net/npm/jszip@3.10.1/+esm')).default;
    const zip = new JSZip();

    for (let i = 0; i < state.pages.length; i++) {
      const page = state.pages[i];
      if (!page.correctedBlob) continue;

      const filename = `page-${i + 1}.jpg`;
      zip.file(filename, page.correctedBlob);
    }

    const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } });
    downloadBlob(blob, 'document-pages.zip');
    showToast('ZIP downloaded');
  } catch (e) {
    console.error('ZIP export failed:', e);
    showToast('ZIP export failed');
  }
}

function exportCurrentPage() {
  const page = state.pages[state.currentPageIndex];
  if (!page.correctedBlob) {
    showToast('No scanned page to download');
    return;
  }

  downloadBlob(page.correctedBlob, `page-${state.currentPageIndex + 1}.jpg`);
  showToast('Image downloaded');
  els.exportPanel.classList.remove('visible');
  els.exportPanel.setAttribute('aria-hidden', 'true');
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ============================================================================
// UI STATE MANAGEMENT
// ============================================================================

function updateUIForPages() {
  const hasPages = state.pages.length > 0;
  const hasScanned = state.pages.some(p => p.correctedBlob);

  // Enable/disable secondary actions
  els.btnAutodetect.disabled = !hasPages;
  els.btnReset.disabled = !hasPages;
  els.btnScan.disabled = !hasPages;

  // Show/hide export button in header
  if (hasScanned) {
    // Could add export button to header if needed
  }
}

function resetToIdle() {
  state.pages = [];
  state.currentPageIndex = -1;
  state.currentFilter = 'original';
  state.contrast = 1;
  state.brightness = 1;
  state.lastAutoCorners = null;

  els.emptyState.style.display = 'flex';
  els.sourceCanvas.style.display = 'none';
  els.cornerLayer.style.display = 'none';
  els.filterStrip.classList.remove('visible');
  els.filterStrip.setAttribute('aria-hidden', 'true');
  els.filmstrip.classList.remove('visible');
  els.filmstrip.setAttribute('aria-hidden', 'true');
  els.bottomControls.style.display = 'flex';
  setAppState('idle');
  updateUIForPages();
  clearState();
}

function savePageState() {
  if (state.currentPageIndex >= 0) {
    const page = state.pages[state.currentPageIndex];
    page.corners = getCurrentCorners();
    page.filter = state.currentFilter;
    page.contrast = state.contrast;
    page.brightness = state.brightness;
    saveState();
  }
}

// ============================================================================
// EVENT HANDLERS
// ============================================================================

function initEventListeners() {
  // Gallery upload
  els.fileGallery.addEventListener('change', (e) => {
    if (e.target.files[0]) handleFileInput(e.target.files[0]);
    e.target.value = '';
  });

  // Camera capture
  els.fileCamera.addEventListener('change', (e) => {
    if (e.target.files[0]) handleFileInput(e.target.files[0]);
    e.target.value = '';
  });

  // Corner handles
  $$('.corner-handle', els.cornerLayer).forEach(handle => {
    const corner = handle.dataset.corner;
    handle.addEventListener('pointerdown', (e) => handlePointerDown(e, corner));
    handle.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        handlePointerDown({ clientX: parseFloat(handle.style.left), clientY: parseFloat(handle.style.top), preventDefault: () => {} }, corner);
      }
    });
  });

  // Auto-detect
  els.btnAutodetect.addEventListener('click', autoDetectEdges);

  // Reset corners
  els.btnReset.addEventListener('click', () => {
    if (state.lastAutoCorners) {
      setCurrentCorners(state.lastAutoCorners);
    } else {
      const corners = getDefaultCorners(state.sourceWidth, state.sourceHeight);
      setCurrentCorners(corners);
    }
    showToast('Corners reset');
  });

  // Scan
  els.btnScan.addEventListener('click', straightenAndScan);

  // Filter modes
  $$('.filter-mode', els.filterStrip).forEach(btn => {
    btn.addEventListener('click', () => setFilter(btn.dataset.filter));
  });

  // Contrast slider
  els.sliderContrast.addEventListener('input', (e) => setContrast(parseFloat(e.target.value)));

  // Brightness slider
  els.sliderBrightness.addEventListener('input', (e) => setBrightness(parseFloat(e.target.value)));

  // Export panel
  els.btnSettings.addEventListener('click', () => {
    els.exportPanel.classList.add('visible');
    els.exportPanel.setAttribute('aria-hidden', 'false');
  });

  els.btnCloseExport.addEventListener('click', () => {
    els.exportPanel.classList.remove('visible');
    els.exportPanel.setAttribute('aria-hidden', 'true');
  });

  els.btnDownloadPdf.addEventListener('click', exportAsPDF);
  els.btnDownloadZip.addEventListener('click', exportAsZIP);
  els.btnDownloadSingle.addEventListener('click', exportCurrentPage);

  // Close filmstrip
  els.btnCloseFilmstrip.addEventListener('click', () => {
    els.filmstrip.classList.remove('visible');
    els.filmstrip.setAttribute('aria-hidden', 'true');
  });

  // Error banner dismiss
  els.errorDismiss.addEventListener('click', hideError);

  // Prevent scroll on workspace during drag
  els.workspace.addEventListener('touchmove', (e) => {
    if (state.isDragging) e.preventDefault();
  }, { passive: false });

  // Handle window resize
  window.addEventListener('resize', () => {
    if (state.sourceImage) {
      drawSourceImage();
      const corners = getCurrentCorners();
      updateCornerHandles(corners);
    }
  });

  // Keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;

    switch (e.key) {
      case 'Escape':
        if (els.exportPanel.classList.contains('visible')) {
          els.exportPanel.classList.remove('visible');
          els.exportPanel.setAttribute('aria-hidden', 'true');
        }
        if (els.filmstrip.classList.contains('visible')) {
          els.filmstrip.classList.remove('visible');
          els.filmstrip.setAttribute('aria-hidden', 'true');
        }
        break;
      case 'Delete':
      case 'Backspace':
        if (state.currentPageIndex >= 0 && els.filmstrip.classList.contains('visible')) {
          deletePage(state.currentPageIndex);
        }
        break;
    }
  });
}

// ============================================================================
// INITIALIZATION
// ============================================================================

function initElements() {
  els.app = $('#app');
  els.appHeader = $('#app-header');
  els.workspace = $('#workspace');
  els.imageFrame = $('#image-frame');
  els.sourceCanvas = $('#source-canvas');
  els.cornerLayer = $('#corner-layer');
  els.quadOutline = $('#quad-outline');
  els.quadMask = $('#quad-mask');
  els.loupe = $('#loupe');
  els.loupeCanvas = $('#loupe-canvas');
  els.emptyState = $('#empty-state');
  els.bottomControls = $('#bottom-controls');
  els.fileGallery = $('#file-gallery');
  els.fileCamera = $('#file-camera');
  els.btnGallery = $('#btn-gallery');
  els.btnCamera = $('#btn-camera');
  els.btnAutodetect = $('#btn-autodetect');
  els.btnReset = $('#btn-reset');
  els.btnScan = $('#btn-scan');
  els.filterStrip = $('#filter-strip');
  els.sliderContrast = $('#slider-contrast');
  els.sliderBrightness = $('#slider-brightness');
  els.contrastValue = $('#contrast-value');
  els.brightnessValue = $('#brightness-value');
  els.filmstrip = $('#filmstrip');
  els.filmstripList = $('#filmstrip-list');
  els.btnCloseFilmstrip = $('#btn-close-filmstrip');
  els.errorBanner = $('#error-banner');
  els.errorDismiss = $('#error-dismiss');
  els.toast = $('#toast');
  els.exportPanel = $('#export-panel');
  els.btnCloseExport = $('#btn-close-export');
  els.btnDownloadPdf = $('#btn-download-pdf');
  els.btnDownloadZip = $('#btn-download-zip');
  els.btnDownloadSingle = $('#btn-download-single');
  els.btnSettings = $('#btn-settings');
}

async function init() {
  initElements();
  initEventListeners();

  // Try to restore state
  const restored = loadState();

  if (!restored) {
    // Load sample image on first visit
    await loadSampleImage();
  }

  // Hide loading indicator if any
  document.body.classList.add('loaded');
}

// Start the app
init();