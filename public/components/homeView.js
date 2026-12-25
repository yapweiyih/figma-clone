import { createStarterDocument } from '/src/model/schema.js';
import { renderThumbnailDataUrl, renderThumbnailDataUrlAsync } from '/src/editor/renderer.js';

const TEMPLATES = [
  {
    id: 'mobile-app',
    name: 'Mobile App UI',
    desc: 'iOS screens, cards & tabs',
  },
  {
    id: 'dashboard',
    name: 'Analytics Dashboard',
    desc: 'KPIs, sidebar & charts',
  },
  {
    id: 'design-system',
    name: 'Design System',
    desc: 'Tokens, buttons & inputs',
  },
];

function formatRelativeTime(iso) {
  if (!iso) return 'Just now';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return 'Just now';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Edited just now';
  if (diffSec < 3600) return `Edited ${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `Edited ${Math.floor(diffSec / 3600)}h ago`;
  const days = Math.floor(diffSec / 86400);
  if (days < 7) return `Edited ${days}d ago`;
  return `Edited ${new Date(ts).toLocaleDateString()}`;
}

function safeRenderThumb(page, theme = 'dark', images = {}) {
  if (!page) return '';
  try {
    return renderThumbnailDataUrl(page, 320, 200, { theme, images: images || {} }) || '';
  } catch {
    return '';
  }
}

export class HomeView {
  constructor(container, callbacks) {
    this.container = container;
    this.callbacks = callbacks;
    this.files = [];
    this.searchQuery = '';
    this.offlineMode = false;
    this.theme = 'dark';
    this.templateThumbCache = new Map();
    this.renamingId = null;
    this._floatingExportMenu = null;
    this._outsideClickHandler = null;
  }

  setState({ files, offlineMode, theme }) {
    if (files !== undefined) this.files = files;
    if (offlineMode !== undefined) this.offlineMode = offlineMode;
    if (theme !== undefined) this.theme = theme;
    this.closeExportMenu();
    this.render();
  }

  closeExportMenu() {
    if (this._outsideClickHandler) {
      document.removeEventListener('click', this._outsideClickHandler);
      this._outsideClickHandler = null;
    }
    if (this._floatingExportMenu) {
      this._floatingExportMenu.remove();
      this._floatingExportMenu = null;
    }
  }

  openExportMenu(anchorEl, fileId) {
    const wasSame = this._floatingExportMenu?.dataset.fileId === fileId;
    this.closeExportMenu();
    if (wasSame) return;

    const rect = anchorEl.getBoundingClientRect();
    const menu = document.createElement('div');
    menu.className = 'dropdown-menu';
    menu.dataset.fileId = fileId;
    menu.style.position = 'fixed';
    menu.style.minWidth = '150px';
    menu.style.zIndex = '250';

    const menuWidth = 150;
    const left = Math.max(8, Math.min(window.innerWidth - menuWidth - 8, rect.right - menuWidth));
    const top = Math.min(window.innerHeight - 120, rect.bottom + 4);
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;

    for (const fmt of [
      { id: 'fig', label: 'Export .fig' },
      { id: 'svg', label: 'Export .svg' },
      { id: 'json', label: 'Export .json' },
    ]) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'menu-item';
      item.textContent = fmt.label;
      item.addEventListener('click', (ev) => {
        ev.stopPropagation();
        this.closeExportMenu();
        this.callbacks.onExportFile(fileId, fmt.id);
      });
      menu.appendChild(item);
    }

    document.body.appendChild(menu);
    this._floatingExportMenu = menu;

    this._outsideClickHandler = (ev) => {
      if (!menu.contains(ev.target) && !anchorEl.contains(ev.target)) {
        this.closeExportMenu();
      }
    };
    setTimeout(() => {
      if (this._outsideClickHandler) {
        document.addEventListener('click', this._outsideClickHandler);
      }
    }, 0);
  }

  getTemplateThumb(templateId) {
    const cacheKey = `${templateId}:${this.theme}`;
    if (this.templateThumbCache.has(cacheKey)) {
      return this.templateThumbCache.get(cacheKey);
    }
    try {
      const doc = createStarterDocument(templateId);
      const page = doc.pages.find((p) => p.id === doc.currentPageId) || doc.pages[0];
      const url = safeRenderThumb(page, this.theme, doc.images || {});
      this.templateThumbCache.set(cacheKey, url);
      return url;
    } catch {
      return '';
    }
  }

  render() {
    const activeSearch = document.activeElement?.id === 'home-search-input';
    const selStart = activeSearch ? document.activeElement.selectionStart : null;
    const selEnd = activeSearch ? document.activeElement.selectionEnd : null;

    this.container.innerHTML = '';

    // Header
    const header = document.createElement('header');
    header.className = 'home-header';

    const brand = document.createElement('div');
    brand.className = 'home-brand';
    brand.innerHTML = `
      <div class="brand-mark" aria-hidden="true">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
          <path d="M3.5 5H12.5M3.5 11H12.5M5 3.5V12.5M11 3.5V12.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
          <rect x="6.3" y="6.3" width="3.4" height="3.4" rx="0.6" fill="currentColor"/>
        </svg>
      </div>
      <span>OpenFig</span>
      <span class="sync-pill ${this.offlineMode ? 'offline' : ''}">
        ${this.offlineMode ? 'LocalStorage Mode' : 'Local Server'}
      </span>
    `;

    const searchWrap = document.createElement('div');
    searchWrap.className = 'home-search-wrap';
    searchWrap.innerHTML = `
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
        <circle cx="7" cy="7" r="4.5" stroke="currentColor" stroke-width="1.3"/>
        <path d="M10.5 10.5L13.5 13.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>
      </svg>
    `;
    const searchInput = document.createElement('input');
    searchInput.id = 'home-search-input';
    searchInput.className = 'home-search-input';
    searchInput.type = 'search';
    searchInput.placeholder = 'Search design files...';
    searchInput.value = this.searchQuery;
    searchInput.addEventListener('input', (e) => {
      this.searchQuery = e.target.value;
      this.renderFilesSectionOnly();
    });
    searchWrap.appendChild(searchInput);

    const actions = document.createElement('div');
    actions.className = 'home-header-actions';

    const themeBtn = document.createElement('button');
    themeBtn.className = 'icon-btn';
    themeBtn.title = 'Toggle theme';
    themeBtn.innerHTML = `
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
        <circle cx="8" cy="8" r="3.2" stroke="currentColor" stroke-width="1.3"/>
        <path d="M8 1.5V3M8 13V14.5M1.5 8H3M13 8H14.5M3.4 3.4L4.5 4.5M11.5 11.5L12.6 12.6M12.6 3.4L11.5 4.5M4.5 11.5L3.4 12.6" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>
      </svg>
    `;
    themeBtn.addEventListener('click', () => this.callbacks.onToggleTheme());

    const importBtn = document.createElement('button');
    importBtn.id = 'home-import-btn';
    importBtn.className = 'btn btn-secondary';
    importBtn.textContent = 'Import .fig / .json / .svg';
    importBtn.addEventListener('click', () => this.callbacks.onTriggerImport());

    const newBtn = document.createElement('button');
    newBtn.id = 'home-new-btn';
    newBtn.className = 'btn btn-primary';
    newBtn.textContent = '+ New design file';
    newBtn.addEventListener('click', () => this.callbacks.onCreateBlank());

    actions.append(themeBtn, importBtn, newBtn);
    header.append(brand, searchWrap, actions);
    this.container.appendChild(header);

    // Content
    const content = document.createElement('div');
    content.className = 'home-content';
    const containerEl = document.createElement('div');
    containerEl.className = 'home-container';

    // Top grid: Dropzone + Templates
    const topGrid = document.createElement('div');
    topGrid.className = 'home-top-grid';

    const dropzone = document.createElement('div');
    dropzone.className = 'dropzone-card';
    dropzone.tabIndex = 0;
    dropzone.innerHTML = `
      <div class="dropzone-icon">
        <svg width="18" height="18" viewBox="0 0 16 16" fill="none">
          <path d="M8 10.5V2.5M8 2.5L5 5.5M8 2.5L11 5.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
          <path d="M2.5 10.5V12.5C2.5 13.1 2.9 13.5 3.5 13.5H12.5C13.1 13.5 13.5 13.1 13.5 12.5V10.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
        </svg>
      </div>
      <div class="dropzone-title">Import .fig / .json / .svg</div>
      <div class="dropzone-sub">Drag and drop files here, or click to browse</div>
    `;
    dropzone.addEventListener('click', () => this.callbacks.onTriggerImport());
    dropzone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        this.callbacks.onTriggerImport();
      }
    });
    dropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropzone.classList.add('dragover');
    });
    dropzone.addEventListener('dragleave', () => {
      dropzone.classList.remove('dragover');
    });
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('dragover');
      const file = e.dataTransfer?.files?.[0];
      if (file) {
        this.callbacks.onImportFile(file);
      }
    });

    const templatesBox = document.createElement('div');
    const tplHeader = document.createElement('div');
    tplHeader.className = 'section-header';
    tplHeader.innerHTML = `<span class="section-title">Starter templates</span>`;
    templatesBox.appendChild(tplHeader);

    const tplGrid = document.createElement('div');
    tplGrid.className = 'templates-grid';
    for (const tpl of TEMPLATES) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'template-card';
      card.dataset.templateId = tpl.id;

      const thumbUrl = this.getTemplateThumb(tpl.id);
      const preview = document.createElement('div');
      preview.className = 'template-preview';
      if (thumbUrl) {
        const img = document.createElement('img');
        img.src = thumbUrl;
        img.alt = tpl.name;
        preview.appendChild(img);
      }

      const meta = document.createElement('div');
      meta.className = 'template-meta';
      meta.innerHTML = `
        <div>
          <div class="template-name">${tpl.name}</div>
          <div class="template-desc">${tpl.desc}</div>
        </div>
        <span class="template-use">Use</span>
      `;

      card.append(preview, meta);
      card.addEventListener('click', () => this.callbacks.onCreateTemplate(tpl.id));
      tplGrid.appendChild(card);
    }
    templatesBox.appendChild(tplGrid);

    topGrid.append(dropzone, templatesBox);
    containerEl.appendChild(topGrid);

    this.filesSection = document.createElement('section');
    containerEl.appendChild(this.filesSection);
    this.renderFilesSectionOnly();

    content.appendChild(containerEl);
    this.container.appendChild(content);

    if (activeSearch) {
      const restored = document.getElementById('home-search-input');
      if (restored) {
        restored.focus();
        if (selStart !== null && selEnd !== null) {
          restored.setSelectionRange(selStart, selEnd);
        }
      }
    }
  }

  renderFilesSectionOnly() {
    if (!this.filesSection) return;
    this.filesSection.innerHTML = '';

    const q = this.searchQuery.trim().toLowerCase();
    const filtered = this.files.filter((f) =>
      !q ? true : String(f.name || 'Untitled').toLowerCase().includes(q)
    );

    const header = document.createElement('div');
    header.className = 'section-header';
    header.innerHTML = `
      <span class="section-title">Recent files (${filtered.length})</span>
    `;
    this.filesSection.appendChild(header);

    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.innerHTML = q
        ? `No files matching "<strong>${escapeHtml(this.searchQuery)}</strong>".`
        : 'No design files yet. Create a blank file, pick a starter template, or drop a <code>.fig</code> file above.';
      this.filesSection.appendChild(empty);
      return;
    }

    const grid = document.createElement('div');
    grid.className = 'files-grid';

    for (const file of filtered) {
      const card = document.createElement('div');
      card.className = 'file-card';
      card.dataset.fileId = file.id;

      const thumbBtn = document.createElement('button');
      thumbBtn.type = 'button';
      thumbBtn.className = 'file-thumb-btn';
      thumbBtn.title = `Open ${file.name}`;
      const previewPage = file.previewPage || (Array.isArray(file.pages) ? file.pages[0] : null);
      const thumbUrl = safeRenderThumb(previewPage, this.theme, file.images);
      if (thumbUrl) {
        const img = document.createElement('img');
        img.src = thumbUrl;
        img.alt = file.name || 'Untitled';
        thumbBtn.appendChild(img);
        if (previewPage && file.images && Object.keys(file.images).length > 0) {
          const themeSnap = this.theme;
          renderThumbnailDataUrlAsync(previewPage, 320, 200, {
            theme: themeSnap,
            document: file,
            images: file.images,
          })
            .then((asyncUrl) => {
              if (asyncUrl && img.isConnected) img.src = asyncUrl;
            })
            .catch(() => {});
        }
      }
      thumbBtn.addEventListener('click', () => this.callbacks.onOpenFile(file.id));

      const body = document.createElement('div');
      body.className = 'file-card-body';

      const info = document.createElement('div');
      info.className = 'file-card-info';

      if (this.renamingId === file.id) {
        const renameInp = document.createElement('input');
        renameInp.type = 'text';
        renameInp.className = 'file-card-rename';
        renameInp.value = file.name || 'Untitled';
        let settled = false;
        const commit = () => {
          if (settled) return;
          settled = true;
          const nextName = renameInp.value.trim();
          this.renamingId = null;
          if (nextName && nextName !== file.name) {
            this.callbacks.onRenameFile(file.id, nextName);
          } else {
            this.renderFilesSectionOnly();
          }
        };
        const cancel = () => {
          if (settled) return;
          settled = true;
          this.renamingId = null;
          this.renderFilesSectionOnly();
        };
        renameInp.addEventListener('keydown', (e) => {
          e.stopPropagation();
          if (e.key === 'Enter') {
            e.preventDefault();
            commit();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            cancel();
          }
        });
        renameInp.addEventListener('blur', commit);
        info.appendChild(renameInp);
        setTimeout(() => {
          renameInp.focus();
          renameInp.select();
        }, 0);
      } else {
        const titleEl = document.createElement('div');
        titleEl.className = 'file-card-title';
        titleEl.textContent = file.name || 'Untitled';
        titleEl.title = 'Click to open · Double-click to rename';
        let openTimer = null;
        titleEl.addEventListener('click', () => {
          if (openTimer) clearTimeout(openTimer);
          openTimer = setTimeout(() => {
            openTimer = null;
            this.callbacks.onOpenFile(file.id);
          }, 220);
        });
        titleEl.addEventListener('dblclick', (e) => {
          e.stopPropagation();
          if (openTimer) {
            clearTimeout(openTimer);
            openTimer = null;
          }
          this.renamingId = file.id;
          this.renderFilesSectionOnly();
        });
        info.appendChild(titleEl);
      }

      const sub = document.createElement('div');
      sub.className = 'file-card-sub';
      sub.textContent =
        formatRelativeTime(file.updatedAt || file.createdAt) +
        (file._dirtyLocal
          ? ' · Unsynced local edits'
          : file._localOnly
          ? ' · Saved in this browser only'
          : '');
      info.appendChild(sub);

      const actions = document.createElement('div');
      actions.className = 'file-card-actions';

      const renameBtn = document.createElement('button');
      renameBtn.className = 'icon-btn';
      renameBtn.title = 'Rename';
      renameBtn.innerHTML = `
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
          <path d="M11 2.5L13.5 5L5.5 13H3V10.5L11 2.5Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>
        </svg>
      `;
      renameBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.renamingId = file.id;
        this.renderFilesSectionOnly();
      });

      const dupBtn = document.createElement('button');
      dupBtn.className = 'icon-btn';
      dupBtn.title = 'Duplicate';
      dupBtn.innerHTML = `
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
          <rect x="5" y="5" width="8.5" height="8.5" rx="1.2" stroke="currentColor" stroke-width="1.3"/>
          <path d="M11 5V3.5C11 2.95 10.55 2.5 10 2.5H3.5C2.95 2.5 2.5 2.95 2.5 3.5V10C2.5 10.55 2.95 11 3.5 11H5" stroke="currentColor" stroke-width="1.3"/>
        </svg>
      `;
      dupBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.callbacks.onDuplicateFile(file.id);
      });

      const expBtn = document.createElement('button');
      expBtn.className = 'icon-btn';
      expBtn.title = 'Export';
      expBtn.innerHTML = `
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
          <path d="M8 2.5V10M8 10L5 7M8 10L11 7M3 12.5H13" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
      `;
      expBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.openExportMenu(expBtn, file.id);
      });

      const delBtn = document.createElement('button');
      delBtn.className = 'icon-btn';
      delBtn.title = 'Delete';
      delBtn.innerHTML = `
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
          <path d="M3 4.5H13M6 4.5V3H10V4.5M5 4.5V13H11V4.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
      `;
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.callbacks.onDeleteFile(file.id);
      });

      actions.append(renameBtn, dupBtn, expBtn, delBtn);
      body.append(info, actions);
      card.append(thumbBtn, body);
      grid.appendChild(card);
    }

    this.filesSection.appendChild(grid);
  }
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
