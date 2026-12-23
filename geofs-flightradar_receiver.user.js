// ==UserScript==
// @name         GeoFS-flightradar receiver
// @namespace    http://tampermonkey.net/
// @version      1.9.7
// @description  Always loads the latest GeoFS flightradar script from GitHub
// @author       SeaBus
// @match        http://*/geofs.php*
// @match        https://*/geofs.php*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @connect      raw.githubusercontent.com
// @connect      cdn.socket.io
// @connect      geofs-flightradar.duckdns.org
// ==/UserScript==

(function () {
    // ========== 用戶設定 ==========
    // 選項: 'websocket' 或 'socket.io'
    // 如果遇到 WebSocket 連線問題，改成 'socket.io'
    // options: 'http', 'websocket', 'socket.io'
    const DEFAULT_MODE = 'websocket';

    // ==============================

    // 一次性模式覆寫：讀取後立即清除，下一次載入恢復預設
    const override = GM_getValue('nextMode', null);
    if (override) GM_deleteValue('nextMode');
    const mode = override || DEFAULT_MODE;

    const BASE = 'https://raw.githubusercontent.com/seabus0316/GeoFS-flightradar/refs/heads/main/';
    const scripts = [];
    if (mode === 'http') {
        scripts.push('http.js');
    } else {
        if (mode === 'socket.io') {
            scripts.push('socketio.js');
        }
        scripts.push('userscript.js');
    }
    scripts.push('radarthing.js');

    // 將設定傳給全域物件，讓 userscript.js 可以訪問
    window.geofsFlightRadarConfig = {
        mode: mode
    };

    function loadScript(url) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'GET',
                url: url + '?t=' + Date.now(),
                headers: {
                    'Cache-Control': 'no-cache, no-store',
                    'Pragma': 'no-cache'
                },
                onload: (res) => {
                    if (res.status === 200) {
                        // eslint-disable-next-line no-eval
                        eval(res.responseText);
                        resolve();
                    } else {
                        reject(new Error(`HTTP ${res.status} for ${url}`));
                    }
                },
                onerror: reject
            });
        });
    }

    // 依序載入，保持執行順序
    scripts.reduce(
        (chain, file) => chain.then(() => loadScript(BASE + file)),
        Promise.resolve()
    );

    // ========== "cannot connect?" UI ==========
    function buildHelpUI() {
        const btn = document.createElement('button');
        btn.id = 'fr-cannot-connect-btn';
        btn.textContent = 'cannot connect?';
        btn.style.cssText =
            'display:block;width:100%;margin-top:4px;padding:3px 8px;font-size:11px;cursor:pointer;' +
            'background:#222;color:#ddd;border:1px solid #555;border-radius:4px;z-index:99999;';

        // 插在 Fetch / Save / Divert 按鈕列下方（面板由 userscript.js 動態建立）
        const row = document.getElementById('saveBtn').parentElement;
        row.insertAdjacentElement('afterend', btn);

        btn.addEventListener('click', () => {
            if (document.getElementById('fr-cannot-connect-dialog')) return;

            const dlg = document.createElement('div');
            dlg.id = 'fr-cannot-connect-dialog';
            dlg.style.cssText =
                'position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);width:320px;' +
                'padding:16px;background:#1b1b1b;color:#eee;border:1px solid #666;border-radius:8px;' +
                'font:13px/1.5 sans-serif;z-index:100000;box-shadow:0 4px 20px rgba(0,0,0,.6);';

            const title = document.createElement('div');
            title.textContent = 'Connection failed';
            title.style.cssText = 'font-weight:bold;font-size:14px;margin-bottom:8px;';

            const body = document.createElement('div');
            body.innerHTML =
                'Possible causes:<ul style="margin:6px 0 10px 18px;padding:0;">' +
                '<li>Ad blocker / content filter is blocking the connection</li>' +
                '<li>Firewall or network settings are blocking WebSocket</li>' +
                '</ul>';

            const note = document.createElement('div');
            note.style.cssText = 'font-size:11px;color:#999;margin-bottom:8px;';
            note.textContent = mode === 'http'
                ? 'Currently in HTTP mode (resets to default on next load).'
                : 'HTTP mode applies to the next load only, then resets.';

            const link = document.createElement('a');
            link.href = '#';
            link.textContent = 'Switch to http mode';
            link.style.cssText = 'color:#4da3ff;text-decoration:underline;cursor:pointer;';
            link.addEventListener('click', (e) => {
                e.preventDefault();
                GM_setValue('nextMode', 'http');
                location.reload();
            });

            const close = document.createElement('button');
            close.textContent = '×';
            close.style.cssText =
                'position:absolute;top:4px;right:8px;background:none;border:none;color:#aaa;' +
                'font-size:18px;cursor:pointer;';
            close.addEventListener('click', () => dlg.remove());

            dlg.append(close, title, body, note, link);
            document.body.appendChild(dlg);
        });
    }

    // 等待 userscript.js 建立 UI 後再插入（只插一次）
    const waitUI = setInterval(() => {
        if (document.getElementById('saveBtn')) {
            clearInterval(waitUI);
            if (!document.getElementById('fr-cannot-connect-btn')) buildHelpUI();
        }
    }, 500);
})();
