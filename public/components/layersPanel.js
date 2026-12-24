const CLOSE_SVG =
  '<svg width="10" height="10" viewBox="0 0 12 12" fill="none"><path d="M2.5 2.5L9.5 9.5M9.5 2.5L2.5 9.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>';
const UP_SVG =
  '<svg width="10" height="10" viewBox="0 0 12 12" fill="none"><path d="M6 9.5V2.5M6 2.5L3 5.5M6 2.5L9 5.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const DOWN_SVG =
  '<svg width="10" height="10" viewBox="0 0 12 12" fill="none"><path d="M6 2.5V9.5M6 9.5L3 6.5M6 9.5L9 6.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function getTypeIconSvg(type) {
  switch (type) {
    case 'FRAME':
      return '<svg width="12" height="12" viewBox="0 0 14 14" fill="none"><path d="M4.2 1.5V12.5M9.8 1.5V12.5M1.5 4.2H12.5M1.5 9.8H12.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>';
    case 'GROUP':
      return '<svg width="12" height="12" viewBox="0 0 14 14" fill="none"><rect x="2" y="2" width="10" height="10" rx="1" stroke="currentColor" stroke-width="1.1" stroke-dasharray="2 1.5"/></svg>';
    case 'SECTION':
      return '<svg width="12" height="12" viewBox="0 0 14 14" fill="none"><rect x="1.8" y="2.2" width="10.4" height="9.6" rx="1.2" stroke="currentColor" stroke-width="1.2"/><path d="M1.8 4.8H6.5V2.2" stroke="currentColor" stroke-width="1.1"/></svg>';
    case 'ELLIPSE':
      return '<svg width="12" height="12" viewBox="0 0 14 14" fill="none"><circle cx="7" cy="7" r="4.8" stroke="currentColor" stroke-width="1.2"/></svg>';
    case 'LINE':
      return '<svg width="12" height="12" viewBox="0 0 14 14" fill="none"><path d="M2.5 11.5L11.5 2.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>';
    case 'ARROW':
      return '<svg width="12" height="12" viewBox="0 0 14 14" fill="none"><path d="M2.5 11.5L11.5 2.5M11.5 2.5H7M11.5 2.5V7" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    case 'POLYGON':
      return '<svg width="12" height="12" viewBox="0 0 14 14" fill="none"><path d="M7 2L11.8 11H2.2L7 2Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>';
    case 'STAR':
      return '<svg width="12" height="12" viewBox="0 0 14 14" fill="none"><path d="M7 1.8L8.6 5.1L12.2 5.6L9.6 8.1L10.2 11.7L7 10L3.8 11.7L4.4 8.1L1.8 5.6L5.4 5.1L7 1.8Z" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/></svg>';
    case 'VECTOR':
      return '<svg width="12" height="12" viewBox="0 0 14 14" fill="none"><path d="M2.5 11C4 5 10 9 11.5 3" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/><circle cx="2.5" cy="11" r="1.2" fill="currentColor"/><circle cx="11.5" cy="3" r="1.2" fill="currentColor"/></svg>';
    case 'TEXT':
      return '<svg width="12" height="12" viewBox="0 0 14 14" fill="none"><path d="M2.5 3H11.5M7 3V11.5M5 11.5H9" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>';
    case 'IMAGE':
      return '<svg width="12" height="12" viewBox="0 0 14 14" fill="none"><rect x="2" y="2.5" width="10" height="9" rx="1.2" stroke="currentColor" stroke-width="1.2"/><path d="M2.5 9.5L5.5 6.8L8 9L9.8 7.5L11.8 9.5" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/></svg>';
    case 'RECTANGLE':
    default:
      return '<svg width="12" height="12" viewBox="0 0 14 14" fill="none"><rect x="2.2" y="2.2" width="9.6" height="9.6" rx="1.2" stroke="currentColor" stroke-width="1.2"/></svg>';
  }
}

export class LayersPanel {
  constructor({ pagesEl, layersEl, addPageBtn, callbacks }) {
    this.pagesEl = pagesEl;
    this.layersEl = layersEl;
    this.addPageBtn = addPageBtn;
    this.callbacks = callbacks;

    this.document = null;
    this.page = null;
    this.selectedIds = [];
    this.expandedIds = new Set();
    this.renamingNodeId = null;
    this.renamingPageId = null;
    this.dragNodeId = null;

    if (this.addPageBtn) {
      this.addPageBtn.addEventListener('click', () => this.callbacks.onAddPage());
    }
  }

  setState({ document: doc, page, selectedIds }) {
    const prevPageId = this.page?.id;
    const prevSelectedKey = this.selectedIds.join(',');
    this.document = doc;
    this.page = page;
    this.selectedIds = Array.isArray(selectedIds) ? selectedIds : [];

    if (page && page.id !== prevPageId) {
      for (const child of page.children || []) {
        if (Array.isArray(child.children) && child.children.length > 0) {
          this.expandedIds.add(child.id);
        }
      }
    }

    if (page && this.selectedIds.join(',') !== prevSelectedKey) {
      this.expandAncestorsForSelection();
    }

    this.renderPages();
    this.renderLayers();
  }

  expandAncestorsForSelection() {
    if (!this.page) return;
    const expandPath = (nodes, targetId) => {
      for (const node of nodes || []) {
        if (node.id === targetId) return true;
        if (Array.isArray(node.children) && expandPath(node.children, targetId)) {
          this.expandedIds.add(node.id);
          return true;
        }
      }
      return false;
    };
    for (const id of this.selectedIds) {
      expandPath(this.page.children, id);
    }
  }

  renderPages() {
    if (!this.pagesEl || !this.document) return;
    this.pagesEl.innerHTML = '';

    const pages = this.document.pages || [];
    for (const p of pages) {
      const row = document.createElement('div');
      row.className = `page-row ${p.id === this.page?.id ? 'active' : ''}`;
      row.dataset.pageId = p.id;

      if (this.renamingPageId === p.id) {
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.className = 'inline-rename-input';
        inp.value = p.name || 'Page';
        let settled = false;
        const commit = () => {
          if (settled) return;
          settled = true;
          const next = inp.value.trim();
          this.renamingPageId = null;
          if (next && next !== p.name) {
            this.callbacks.onRenamePage(p.id, next);
          } else {
            this.renderPages();
          }
        };
        const cancel = () => {
          if (settled) return;
          settled = true;
          this.renamingPageId = null;
          this.renderPages();
        };
        inp.addEventListener('keydown', (e) => {
          e.stopPropagation();
          if (e.key === 'Enter') {
            e.preventDefault();
            commit();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            cancel();
          }
        });
        inp.addEventListener('blur', commit);
        row.appendChild(inp);
        setTimeout(() => {
          inp.focus();
          inp.select();
        }, 0);
      } else {
        const nameSpan = document.createElement('span');
        nameSpan.className = 'page-row-name';
        nameSpan.textContent = p.name || 'Page';
        row.appendChild(nameSpan);

        const actions = document.createElement('div');
        actions.className = 'page-row-actions';
        if (pages.length > 1) {
          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'layer-mini-btn';
          delBtn.title = 'Delete page';
          delBtn.setAttribute('aria-label', 'Delete page');
          delBtn.innerHTML = CLOSE_SVG;
          delBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this.callbacks.onDeletePage(p.id);
          });
          actions.appendChild(delBtn);
        }
        row.appendChild(actions);

        row.addEventListener('click', () => {
          if (p.id !== this.page?.id) {
            this.callbacks.onSelectPage(p.id);
          }
        });
        row.addEventListener('dblclick', (e) => {
          e.stopPropagation();
          this.renamingPageId = p.id;
          this.renderPages();
        });
      }

      this.pagesEl.appendChild(row);
    }
  }

  renderLayers() {
    if (!this.layersEl) return;
    this.layersEl.innerHTML = '';

    if (!this.page || !Array.isArray(this.page.children) || this.page.children.length === 0) {
      const empty = document.createElement('div');
      empty.style.padding = '16px 12px';
      empty.style.color = 'var(--text-muted)';
      empty.style.fontSize = '11px';
      empty.textContent = 'No layers on this page yet.';
      this.layersEl.appendChild(empty);
      return;
    }

    const selectedSet = new Set(this.selectedIds);
    const renderChildren = (children, depth) => {
      for (let i = children.length - 1; i >= 0; i--) {
        const node = children[i];
        const hasChildren = Array.isArray(node.children) && node.children.length > 0;
        const isContainer = node.type === 'FRAME' || node.type === 'GROUP' || node.type === 'SECTION';
        const isExpanded = this.expandedIds.has(node.id);
        const isSelected = selectedSet.has(node.id);
        const isVisible = node.visible !== false;
        const isLocked = Boolean(node.locked);

        const row = document.createElement('div');
        row.className = [
          'layer-row',
          isSelected ? 'selected' : '',
          !isVisible ? 'is-hidden' : '',
          !isVisible || isLocked ? 'has-state-flags' : '',
        ]
          .filter(Boolean)
          .join(' ');
        row.style.paddingLeft = `${6 + depth * 14}px`;
        row.dataset.nodeId = node.id;
        row.draggable = this.renamingNodeId !== node.id;

        const expBtn = document.createElement('button');
        expBtn.type = 'button';
        expBtn.className = 'layer-expand-btn';
        if (hasChildren) {
          expBtn.innerHTML = isExpanded
            ? '<svg width="8" height="8" viewBox="0 0 10 10" fill="none"><path d="M2.5 3.5L5 6.5L7.5 3.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>'
            : '<svg width="8" height="8" viewBox="0 0 10 10" fill="none"><path d="M3.5 2.5L6.5 5L3.5 7.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>';
          expBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (this.expandedIds.has(node.id)) {
              this.expandedIds.delete(node.id);
            } else {
              this.expandedIds.add(node.id);
            }
            this.renderLayers();
          });
        } else {
          expBtn.style.visibility = 'hidden';
        }

        const iconSpan = document.createElement('span');
        iconSpan.className = `layer-type-icon ${node.type === 'FRAME' ? 'frame-icon' : ''}`;
        iconSpan.innerHTML = getTypeIconSvg(node.type);

        row.append(expBtn, iconSpan);

        if (this.renamingNodeId === node.id) {
          const inp = document.createElement('input');
          inp.type = 'text';
          inp.className = 'inline-rename-input';
          inp.value = node.name || node.type;
          let settled = false;
          const commit = () => {
            if (settled) return;
            settled = true;
            const next = inp.value.trim();
            this.renamingNodeId = null;
            if (next && next !== node.name) {
              this.callbacks.onRenameNode(node.id, next);
            } else {
              this.renderLayers();
            }
          };
          const cancel = () => {
            if (settled) return;
            settled = true;
            this.renamingNodeId = null;
            this.renderLayers();
          };
          inp.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Enter') {
              e.preventDefault();
              commit();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              cancel();
            }
          });
          inp.addEventListener('blur', commit);
          row.appendChild(inp);
          setTimeout(() => {
            inp.focus();
            inp.select();
          }, 0);
        } else {
          const nameEl = document.createElement('span');
          nameEl.className = 'layer-name';
          nameEl.textContent = node.name || node.type;
          row.appendChild(nameEl);
        }

        const controls = document.createElement('div');
        controls.className = 'layer-row-controls';

        const upBtn = document.createElement('button');
        upBtn.type = 'button';
        upBtn.className = 'layer-mini-btn';
        upBtn.title = 'Bring forward';
        upBtn.disabled = i === children.length - 1;
        upBtn.innerHTML = UP_SVG;
        upBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          this.callbacks.onReorderStep(node.id, +1);
        });

        const downBtn = document.createElement('button');
        downBtn.type = 'button';
        downBtn.className = 'layer-mini-btn';
        downBtn.title = 'Send backward';
        downBtn.disabled = i === 0;
        downBtn.innerHTML = DOWN_SVG;
        downBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          this.callbacks.onReorderStep(node.id, -1);
        });

        const lockBtn = document.createElement('button');
        lockBtn.type = 'button';
        lockBtn.className = `layer-mini-btn ${isLocked ? 'active-flag' : ''}`;
        lockBtn.title = isLocked ? 'Unlock' : 'Lock';
        lockBtn.innerHTML = isLocked
          ? '<svg width="10" height="10" viewBox="0 0 12 12" fill="none"><rect x="2.5" y="5.5" width="7" height="5" rx="1" stroke="currentColor" stroke-width="1.1"/><path d="M4 5.5V4a2 2 0 0 1 4 0v1.5" stroke="currentColor" stroke-width="1.1"/></svg>'
          : '<svg width="10" height="10" viewBox="0 0 12 12" fill="none"><rect x="2.5" y="5.5" width="7" height="5" rx="1" stroke="currentColor" stroke-width="1.1"/><path d="M4 5.5V4a2 2 0 0 1 3.8-.8" stroke="currentColor" stroke-width="1.1"/></svg>';
        lockBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          this.callbacks.onToggleLock(node.id);
        });

        const visBtn = document.createElement('button');
        visBtn.type = 'button';
        visBtn.className = `layer-mini-btn ${!isVisible ? 'active-flag' : ''}`;
        visBtn.title = isVisible ? 'Hide' : 'Show';
        visBtn.innerHTML = isVisible
          ? '<svg width="11" height="11" viewBox="0 0 14 14" fill="none"><path d="M1.5 7C2.8 4.6 4.7 3.5 7 3.5C9.3 3.5 11.2 4.6 12.5 7C11.2 9.4 9.3 10.5 7 10.5C4.7 10.5 2.8 9.4 1.5 7Z" stroke="currentColor" stroke-width="1.1"/><circle cx="7" cy="7" r="1.5" stroke="currentColor" stroke-width="1.1"/></svg>'
          : '<svg width="11" height="11" viewBox="0 0 14 14" fill="none"><path d="M2 2L12 12M4.5 4.2C5.3 3.7 6.1 3.5 7 3.5C9.3 3.5 11.2 4.6 12.5 7C12 7.9 11.4 8.7 10.6 9.3M8.8 10.2C8.2 10.4 7.6 10.5 7 10.5C4.7 10.5 2.8 9.4 1.5 7C2.1 5.9 2.9 5.1 3.8 4.5" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>';
        visBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          this.callbacks.onToggleVisible(node.id);
        });

        controls.append(upBtn, downBtn, lockBtn, visBtn);
        row.appendChild(controls);

        row.addEventListener('click', (e) => {
          const additive = e.shiftKey || e.metaKey || e.ctrlKey;
          this.callbacks.onSelectNode(node.id, additive);
        });

        row.addEventListener('dblclick', (e) => {
          e.stopPropagation();
          this.renamingNodeId = node.id;
          this.renderLayers();
        });

        // Drag and drop reordering (supports dropping into empty containers)
        row.addEventListener('dragstart', (e) => {
          this.dragNodeId = node.id;
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', node.id);
        });

        const getDropPosition = (e) => {
          const rect = row.getBoundingClientRect();
          const ratio = (e.clientY - rect.top) / Math.max(1, rect.height);
          if (isContainer) {
            if (ratio < 0.25) return 'after'; // above in reversed list = after in array
            if (ratio > 0.75) return 'before';
            return 'inside';
          }
          return ratio < 0.5 ? 'after' : 'before';
        };

        row.addEventListener('dragover', (e) => {
          if (!this.dragNodeId || this.dragNodeId === node.id) return;
          e.preventDefault();
          const pos = getDropPosition(e);
          row.classList.toggle('drag-over-top', pos === 'after');
          row.classList.toggle('drag-over-bottom', pos === 'before');
          row.classList.toggle('drag-over-inside', pos === 'inside');
        });

        row.addEventListener('dragleave', () => {
          row.classList.remove('drag-over-top', 'drag-over-bottom', 'drag-over-inside');
        });

        row.addEventListener('drop', (e) => {
          e.preventDefault();
          row.classList.remove('drag-over-top', 'drag-over-bottom', 'drag-over-inside');
          const sourceId = this.dragNodeId || e.dataTransfer.getData('text/plain');
          this.dragNodeId = null;
          if (!sourceId || sourceId === node.id) return;
          const pos = getDropPosition(e);
          if (pos === 'inside') {
            this.expandedIds.add(node.id);
          }
          this.callbacks.onDropReorder(sourceId, node.id, pos);
        });

        row.addEventListener('dragend', () => {
          this.dragNodeId = null;
        });

        this.layersEl.appendChild(row);

        if (hasChildren && isExpanded) {
          renderChildren(node.children, depth + 1);
        }
      }
    };

    renderChildren(this.page.children, 0);

    if (this.selectedIds.length === 1) {
      const targetRow = this.layersEl.querySelector(`[data-node-id="${CSS.escape(this.selectedIds[0])}"]`);
      if (targetRow && typeof targetRow.scrollIntoView === 'function') {
        targetRow.scrollIntoView({ block: 'nearest' });
      }
    }
  }
}
