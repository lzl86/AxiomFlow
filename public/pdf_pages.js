// One instance per document and zoom level. The slots keep scroll geometry;
// only pages in the viewport and its prefetch margin allocate pixels.
const MAX_PIXELS = 12 * 1024 * 1024;

export class PdfPages {
  constructor(doc, scroller, container, onAnnotations) {
    this.doc = doc;
    this.scroller = scroller;
    this.container = container;
    this.onAnnotations = onAnnotations;
    this.slots = new Map();
    this.disposed = false;
  }

  async mount(zoomRatio, legacyScale) {
    const first = await this.doc.getPage(1);
    if (this.disposed) return;
    const base = first.getViewport({ scale: 1 });
    this.width = this.scroller.clientWidth;
    this.fitScale = Math.max(240, this.width - 40) / base.width;
    this.scale = this.fitScale * (legacyScale
      ? Math.min(3, Math.max(0.5, legacyScale / this.fitScale)) : zoomRatio);
    const fragment = document.createDocumentFragment();
    for (let n = 1; n <= this.doc.numPages; n++) {
      const slot = document.createElement('div');
      slot.className = 'pdf-page-slot';
      slot.id = `pdf-slot-${n}`;
      slot.dataset.page = n;
      slot.style.width = Math.floor(base.width * this.scale) + 'px';
      slot.style.height = Math.floor(base.height * this.scale) + 'px';
      slot.innerHTML = `<div class="pdf-slot-placeholder">第 ${n} 页</div>
        <canvas class="pdf-canvas" width="0" height="0" style="display:none"></canvas>
        <div class="textLayer"></div><div class="annotation-layer" data-page="${n}"></div>`;
      this.slots.set(n, { slot, job: null, rendered: false });
      fragment.appendChild(slot);
    }
    this.container.replaceChildren(fragment);
    this.observer = new IntersectionObserver(entries => {
      if (this.disposed) return;
      for (const entry of entries) {
        const n = Number(entry.target.dataset.page);
        const item = this.slots.get(n);
        if (entry.isIntersecting) this.render(item, n);
        else this.release(item);
      }
    }, { root: this.scroller, rootMargin: '800px 0px' });
    for (const item of this.slots.values()) this.observer.observe(item.slot);
  }

  async render(item, n) {
    if (item.job || this.disposed) return;
    const job = {};
    item.job = job;
    const { slot } = item;
    const placeholder = slot.querySelector('.pdf-slot-placeholder');
    try {
      const page = await this.doc.getPage(n);
      if (item.job !== job) return;
      job.page = page;
      const viewport = page.getViewport({ scale: this.scale });
      const outputScale = Math.min(window.devicePixelRatio || 1,
        Math.sqrt(MAX_PIXELS / (viewport.width * viewport.height)));
      const canvas = slot.querySelector('canvas');
      canvas.width = Math.floor(viewport.width * outputScale);
      canvas.height = Math.floor(viewport.height * outputScale);
      slot.style.width = canvas.style.width = Math.floor(viewport.width) + 'px';
      const height = Math.floor(viewport.height);
      canvas.style.height = height + 'px';
      if (slot.style.height !== canvas.style.height) {
        // The first page only estimates the size of unseen pages. Preserve
        // the fraction above the viewport when a different page size arrives.
        const rect = slot.getBoundingClientRect();
        const above = this.scroller.getBoundingClientRect().top - rect.top;
        const fraction = rect.height ? Math.max(0, Math.min(1, above / rect.height)) : 0;
        const top = this.scroller.scrollTop;
        slot.style.height = canvas.style.height;
        if (fraction) this.scroller.scrollTop = top + fraction * (height - rect.height);
      }
      job.paint = page.render({
        canvasContext: canvas.getContext('2d'), viewport,
        transform: outputScale === 1 ? null : [outputScale, 0, 0, outputScale, 0, 0]
      });
      await job.paint.promise;
      if (item.job !== job) return;
      job.paint = null;
      placeholder.style.display = 'none';
      canvas.style.display = 'block';
      item.rendered = true;
      this.onAnnotations(slot, n);

      const content = await page.getTextContent();
      if (item.job !== job || !window.pdfjsLib.renderTextLayer) return;
      const layer = slot.querySelector('.textLayer');
      layer.style.setProperty('--scale-factor', viewport.scale);
      job.text = window.pdfjsLib.renderTextLayer({
        textContentSource: content, container: layer, viewport
      });
      await job.text.promise;
      job.text = null;
    } catch (error) {
      if (item.job !== job) return;
      // Keep an already painted page readable even if its text layer failed.
      if (!item.rendered) {
        placeholder.textContent = `第 ${n} 页载入失败，滚离后返回可重试`;
      }
      console.warn(`第 ${n} 页渲染异常`, error);
    }
  }

  release(item) {
    const { slot, job } = item;
    if (!job) return;
    item.job = null;
    item.rendered = false;
    job.paint?.cancel();
    job.text?.cancel();
    const canvas = slot.querySelector('canvas');
    canvas.width = canvas.height = 0;
    canvas.style.display = 'none';
    slot.querySelector('.textLayer').replaceChildren();
    slot.querySelector('.annotation-layer').replaceChildren();
    slot.querySelector('.pdf-slot-placeholder').style.display = '';
    job.page?.cleanup();
  }

  pageAt(y) {
    // A gap between two pages belongs to the preceding page.
    let lo = 1, hi = this.slots.size;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (this.slots.get(mid).slot.getBoundingClientRect().top <= y) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  dispose() {
    this.disposed = true;
    this.observer?.disconnect();
    for (const item of this.slots.values()) this.release(item);
    this.slots.clear();
    this.container.replaceChildren();
  }
}
