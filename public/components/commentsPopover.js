import { generateId } from '/src/model/schema.js';

const TRASH_SVG =
  '<svg width="12" height="12" viewBox="0 0 16 16" fill="none"><path d="M3 4.5H13M6 4.5V3H10V4.5M5 4.5V13H11V4.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const CHECK_SVG =
  '<svg width="12" height="12" viewBox="0 0 16 16" fill="none"><path d="M3.5 8.5L6.5 11.5L12.5 4.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const REOPEN_SVG =
  '<svg width="12" height="12" viewBox="0 0 16 16" fill="none"><path d="M4.5 5.5H2.5V3.5M3 5.5A5.5 5.5 0 1 1 3.2 10.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const CLOSE_SVG =
  '<svg width="11" height="11" viewBox="0 0 12 12" fill="none"><path d="M2.5 2.5L9.5 9.5M9.5 2.5L2.5 9.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>';

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export class CommentsPopover {
  constructor({ popoverEl, containerEl, getState, onCommitMutation }) {
    this.el = popoverEl;
    this.containerEl = containerEl;
    this.getState = getState;
    this.onCommitMutation = onCommitMutation;
    this.activeCommentId = null;
    this.pendingPos = null;
  }

  isOpen() {
    return Boolean(this.activeCommentId || this.pendingPos);
  }

  handleCanvasClick(worldX, worldY) {
    const { document: doc, page, viewport } = this.getState();
    if (!doc || !page) return;
    const hitRadius = 26 / Math.max(viewport.zoom, 0.1);
    const existing = (doc.comments || []).find(
      (c) =>
        (!c.pageId || c.pageId === page.id) &&
        Math.hypot((c.x || 0) - worldX, (c.y || 0) - worldY) <= hitRadius
    );
    if (existing) {
      this.activeCommentId = existing.id;
      this.pendingPos = null;
    } else {
      this.activeCommentId = null;
      this.pendingPos = { x: worldX, y: worldY, pageId: page.id };
    }
    this.render();
  }

  position() {
    const { document: doc, viewport } = this.getState();
    let wx = 0;
    let wy = 0;
    if (this.activeCommentId) {
      const c = (doc?.comments || []).find((item) => item.id === this.activeCommentId);
      if (!c) {
        this.close();
        return;
      }
      wx = c.x;
      wy = c.y;
    } else if (this.pendingPos) {
      wx = this.pendingPos.x;
      wy = this.pendingPos.y;
    } else {
      return;
    }
    const rect = this.containerEl.getBoundingClientRect();
    const sx = Math.max(12, Math.min(rect.width - 272, wx * viewport.zoom + viewport.x + 18));
    const sy = Math.max(12, Math.min(rect.height - 220, wy * viewport.zoom + viewport.y - 24));
    this.el.style.left = `${Math.round(sx)}px`;
    this.el.style.top = `${Math.round(sy)}px`;
  }

  close() {
    this.activeCommentId = null;
    this.pendingPos = null;
    this.el.classList.add('hidden');
    this.el.innerHTML = '';
  }

  render() {
    if (!this.activeCommentId && !this.pendingPos) {
      this.el.classList.add('hidden');
      return;
    }
    const { document: doc } = this.getState();
    const existing = this.activeCommentId
      ? (doc?.comments || []).find((c) => c.id === this.activeCommentId)
      : null;

    if (this.activeCommentId && !existing) {
      this.close();
      return;
    }

    this.el.classList.remove('hidden');
    this.el.innerHTML = '';
    this.position();

    const hdr = document.createElement('div');
    hdr.className = 'comment-popover-header';
    hdr.innerHTML = `<span>${existing ? 'Comment thread' : 'New comment'}</span>`;

    const hdrBtns = document.createElement('div');
    hdrBtns.style.display = 'flex';
    hdrBtns.style.gap = '4px';

    if (existing) {
      const resBtn = document.createElement('button');
      resBtn.type = 'button';
      resBtn.className = 'icon-btn';
      resBtn.title = existing.resolved ? 'Reopen' : 'Resolve';
      resBtn.innerHTML = existing.resolved ? REOPEN_SVG : CHECK_SVG;
      resBtn.addEventListener('click', () => {
        this.onCommitMutation('Resolve comment', (d) => {
          const target = (d.comments || []).find((c) => c.id === existing.id);
          if (target) target.resolved = !target.resolved;
        });
        this.render();
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'icon-btn';
      delBtn.title = 'Delete comment';
      delBtn.innerHTML = TRASH_SVG;
      delBtn.addEventListener('click', () => {
        this.onCommitMutation('Delete comment', (d) => {
          d.comments = (d.comments || []).filter((c) => c.id !== existing.id);
        });
        this.close();
      });
      hdrBtns.append(resBtn, delBtn);
    }

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'icon-btn';
    closeBtn.setAttribute('aria-label', 'Close comment');
    closeBtn.innerHTML = CLOSE_SVG;
    closeBtn.addEventListener('click', () => this.close());
    hdrBtns.appendChild(closeBtn);
    hdr.appendChild(hdrBtns);
    this.el.appendChild(hdr);

    if (existing) {
      const thread = document.createElement('div');
      thread.className = 'comment-thread';

      const rootBubble = document.createElement('div');
      rootBubble.className = 'comment-bubble';
      rootBubble.innerHTML = `<div class="comment-author">${escapeHtml(existing.author || 'Designer')}</div>`;
      const body = document.createElement('div');
      body.textContent = existing.text;
      rootBubble.appendChild(body);
      thread.appendChild(rootBubble);

      for (const r of existing.replies || []) {
        const rb = document.createElement('div');
        rb.className = 'comment-bubble';
        rb.innerHTML = `<div class="comment-author">${escapeHtml(r.author || 'Designer')}</div>`;
        const rText = document.createElement('div');
        rText.textContent = r.text;
        rb.appendChild(rText);
        thread.appendChild(rb);
      }
      this.el.appendChild(thread);
    }

    const form = document.createElement('form');
    form.className = 'comment-form';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'comment-input';
    input.placeholder = existing ? 'Reply...' : 'Add a comment...';

    const sendBtn = document.createElement('button');
    sendBtn.type = 'submit';
    sendBtn.className = 'btn btn-primary';
    sendBtn.style.height = '28px';
    sendBtn.style.padding = '0 10px';
    sendBtn.textContent = 'Post';

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      if (existing) {
        this.onCommitMutation('Reply to comment', (d) => {
          const target = (d.comments || []).find((c) => c.id === existing.id);
          if (!target) return;
          if (!Array.isArray(target.replies)) target.replies = [];
          target.replies.push({
            id: generateId('reply'),
            author: 'Designer',
            text,
            createdAt: new Date().toISOString(),
          });
        });
      } else if (this.pendingPos) {
        const pos = this.pendingPos;
        const newId = generateId('cmt');
        this.onCommitMutation('Add comment', (d) => {
          if (!Array.isArray(d.comments)) d.comments = [];
          d.comments.push({
            id: newId,
            pageId: pos.pageId,
            x: pos.x,
            y: pos.y,
            author: 'Designer',
            text,
            resolved: false,
            createdAt: new Date().toISOString(),
            replies: [],
          });
        });
        this.activeCommentId = newId;
        this.pendingPos = null;
      }
      this.render();
    });

    form.append(input, sendBtn);
    this.el.appendChild(form);
    setTimeout(() => input.focus(), 0);
  }
}
