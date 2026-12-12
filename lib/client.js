window.__ModuleLoader__.load({
  id: "dsh-browser-live",
  factory: (require) => {
    var module = { exports: {} };

    var NAME = 'dsh-browser-live';
    // browserd 认 BROWSERD_PORT；写死会让抽屉白屏。允许页面用 ?browserdPort= 或全局变量覆盖。
    var PORT = (typeof window !== 'undefined' && Number(window.__BROWSERD_PORT__))
      || Number(new URLSearchParams((typeof location !== 'undefined' && location.search) || '').get('browserdPort'))
      || 41777;
    var KEY_SHAPE = 'dsh-browser-live:shape';   // 'land' | 'port'
    var KEY_ZOOM = 'dsh-browser-live:zoom';     // '1' | '1.5' | '2'
    var KEY_OPEN = 'dsh-browser-live:open';

    var ZOOMS = ['1', '1.5', '2'];

    function liveUrl(zoom) {
      var host = (typeof location !== 'undefined' && location.hostname) || '127.0.0.1';
      var proto = (typeof location !== 'undefined' && location.protocol === 'https:') ? 'https:' : 'http:';
      var parts = [];
      if (zoom && zoom !== '1') parts.push('zoom=' + encodeURIComponent(zoom));
      var q = parts.length ? '?' + parts.join('&') : '';
      return proto + '//' + host + ':' + PORT + '/' + q;
    }

    function css() {
      return [
        '.dshbl-btn{position:fixed;left:0;top:42%;z-index:2147482000;display:flex;align-items:center;justify-content:center;',
        'width:26px;height:86px;padding:0;border:1px solid rgba(255,255,255,.14);border-left:0;border-radius:0 12px 12px 0;',
        'background:rgba(23,26,33,.92);color:#cfd5e3;font:12px/1 -apple-system,"Segoe UI","Noto Sans SC",sans-serif;',
        'writing-mode:vertical-rl;letter-spacing:2px;cursor:pointer;backdrop-filter:blur(6px);',
        'box-shadow:2px 0 12px rgba(0,0,0,.35);transition:background .15s,color .15s,width .15s;}',
        '.dshbl-btn:hover{background:rgba(38,44,56,.96);color:#fff;width:30px;}',
        '.dshbl-btn[data-on="1"]{color:#7fb0ff;}',

        '#dshbl-root[data-open="1"] .dshbl-btn{opacity:0;pointer-events:none;transform:translateX(-40px);}',
        '.dshbl-btn{transition:opacity .18s ease,transform .18s ease,background .15s,color .15s,width .15s;}',
        '.dshbl-drawer{position:fixed;z-index:2147482500;display:flex;flex-direction:column;overflow:hidden;',
        'left:6px;top:58px;width:min(430px,94vw);',
        'height:calc(min(430px,94vw) * 0.75 + 112px);',
        'border:1px solid #262b35;border-radius:12px;background:#0f1115;color:#e6e8ee;',
        'box-shadow:0 10px 34px rgba(0,0,0,.55);',
        'font:13px/1.4 -apple-system,"Segoe UI","Noto Sans SC",sans-serif;',
        'transform:translateX(-108%);opacity:0;pointer-events:none;transition:transform .22s ease,opacity .18s ease;}',
        '.dshbl-drawer[data-open="1"]{transform:translateX(0);opacity:1;pointer-events:auto;}',
        '.dshbl-drawer[data-shape="port"]{left:0;top:0;bottom:0;height:auto;width:min(430px,94vw);',
        'border-radius:0 12px 12px 0;border-left:0;}',

        '.dshbl-head{display:flex;align-items:center;gap:4px;padding:5px 6px;background:#171a21;border-bottom:1px solid #262b35;flex:0 0 auto;}',
        '.dshbl-title{flex:1 1 auto;font-size:12px;color:#9aa3b7;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding-left:2px;}',
        '.dshbl-head button{appearance:none;height:26px;min-width:28px;padding:0 7px;border:1px solid #262b35;border-radius:6px;',
        'background:#1e222b;color:#e6e8ee;font-size:11.5px;cursor:pointer;}',
        '.dshbl-head button:active{background:#2b3140;}',
        '.dshbl-head button[data-active="1"]{border-color:#3a5a92;color:#9fc0ff;}',
        '.dshbl-frame{flex:1 1 auto;border:0;width:100%;height:100%;background:#000;display:block;}',
      ].join('');
    }

    function mount() {
      var old = document.getElementById('dshbl-root');
      if (old && old.parentNode) old.parentNode.removeChild(old);

      var root = document.createElement('div');
      root.id = 'dshbl-root';

      var style = document.createElement('style');
      style.textContent = css();
      root.appendChild(style);

      var btn = document.createElement('button');
      btn.className = 'dshbl-btn';
      btn.type = 'button';
      btn.title = '内置浏览器（Agent 与用户共享同一会话）';
      btn.textContent = '浏览器';

      var drawer = document.createElement('div');
      drawer.className = 'dshbl-drawer';
      drawer.setAttribute('data-open', '0');

      var head = document.createElement('div');
      head.className = 'dshbl-head';

      var title = document.createElement('span');
      title.className = 'dshbl-title';
      title.textContent = '内置浏览器 · 与 Agent 共享';

      function mkBtn(label, tip) {
        var b = document.createElement('button');
        b.type = 'button';
        b.textContent = label;
        b.title = tip;
        return b;
      }

      var shapeBtn = mkBtn('横', '切换 横屏 / 竖屏');
      var zoomBtn = mkBtn('1×', '缩放：1× → 1.5× → 2×（越大看到越多，字越小）');
      var reloadBtn = mkBtn('⟳', '重载面板');
      var popBtn = mkBtn('⤢', '在新标签页打开');
      var closeBtn = mkBtn('✕', '收起面板');

      head.appendChild(title);
      head.appendChild(shapeBtn);
      head.appendChild(zoomBtn);
      head.appendChild(reloadBtn);
      head.appendChild(popBtn);
      head.appendChild(closeBtn);

      var frame = document.createElement('iframe');
      frame.className = 'dshbl-frame';
      frame.setAttribute('allow', 'clipboard-read; clipboard-write');
      frame.setAttribute('referrerpolicy', 'no-referrer');

      drawer.appendChild(head);
      drawer.appendChild(frame);
      root.appendChild(btn);
      root.appendChild(drawer);
      document.body.appendChild(root);

      var shape = 'land';
      var zoom = '1';
      try {
        shape = localStorage.getItem(KEY_SHAPE) || 'land';
        zoom = localStorage.getItem(KEY_ZOOM) || '1';
      } catch (e) { /* ignore */ }
      if (ZOOMS.indexOf(zoom) < 0) zoom = '1';

      var loadedSrc = '';
      function applyFrame() {
        var src = liveUrl(zoom) + (liveUrl(zoom).indexOf('?') < 0 ? '?' : '&') + 'ratio=' + (shape === 'land' ? '4:3' : '3:4');
        if (src === loadedSrc) return;
        loadedSrc = src;
        frame.src = src;
      }
      function paintControls() {
        drawer.setAttribute('data-shape', shape);
        shapeBtn.textContent = shape === 'land' ? '横' : '竖';
        shapeBtn.title = shape === 'land' ? '当前横屏，点一下切竖屏' : '当前竖屏，点一下切横屏';
        zoomBtn.textContent = zoom + '×';
        zoomBtn.setAttribute('data-active', zoom === '1' ? '0' : '1');
      }

      function open() {
        applyFrame();
        root.setAttribute('data-open', '1');
        drawer.setAttribute('data-open', '1');
        btn.setAttribute('data-on', '1');
        try { localStorage.setItem(KEY_OPEN, '1'); } catch (e) { /* ignore */ }
      }
      function close() {
        root.setAttribute('data-open', '0');
        drawer.setAttribute('data-open', '0');
        btn.setAttribute('data-on', '0');
        try { localStorage.setItem(KEY_OPEN, '0'); } catch (e) { /* ignore */ }
      }
      function toggle() {
        if (drawer.getAttribute('data-open') === '1') close(); else open();
      }

      btn.addEventListener('click', toggle);
      closeBtn.addEventListener('click', close);
      popBtn.addEventListener('click', function () { window.open(liveUrl(zoom), '_blank', 'noopener'); });
      reloadBtn.addEventListener('click', function () {
        loadedSrc = '';
        applyFrame();
        frame.src = liveUrl(zoom) + (liveUrl(zoom).indexOf('?') < 0 ? '?' : '&') + 't=' + Date.now();
      });
      shapeBtn.addEventListener('click', function () {
        shape = shape === 'land' ? 'port' : 'land';
        paintControls();
        try { localStorage.setItem(KEY_SHAPE, shape); } catch (e) { /* ignore */ }
        try {
          if (frame.contentWindow) {
            frame.contentWindow.postMessage({ t: 'ratio', ratio: shape === 'land' ? '4:3' : '3:4' }, '*');
          }
        } catch (e) { /* ignore */ }
      });
      zoomBtn.addEventListener('click', function () {
        var i = ZOOMS.indexOf(zoom);
        zoom = ZOOMS[(i + 1) % ZOOMS.length];
        paintControls();
        try { localStorage.setItem(KEY_ZOOM, zoom); } catch (e) { /* ignore */ }
        loadedSrc = '';
        applyFrame();
      });

      function onKey(e) {
        if (e.key === 'Escape' && drawer.getAttribute('data-open') === '1') close();
      }
      document.addEventListener('keydown', onKey);

      paintControls();
      try {
        if (localStorage.getItem(KEY_OPEN) === '1') open();
      } catch (e) { /* ignore */ }

      return function dispose() {
        document.removeEventListener('keydown', onKey);
        frame.src = 'about:blank';
        if (root.parentNode) root.parentNode.removeChild(root);
      };
    }

    function apply(ctx) {
      var dispose = null;
      function start() {
        if (dispose) return;
        try { dispose = mount(); } catch (error) {
          if (typeof console !== 'undefined') console.warn('[browser-live] 面板挂载失败', error);
        }
      }
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', start, { once: true });
      } else {
        start();
      }
      if (ctx && typeof ctx.effect === 'function') {
        ctx.effect(function () {
          return function cleanup() {
            try { if (dispose) dispose(); } finally { dispose = null; }
          };
        }, 'browser-live: 面板');
      }
    }

    module.exports = { name: NAME, apply: apply };
    return module.exports;
  }
});
