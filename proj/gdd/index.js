var config = {
    src: "github", // "jsdeliver"
    pit: "",
    ghurl: "",
    jsd_url: "",
    max_parallel_chunk: 1,
    max_parallel_file: 1,
    lang: undefined
};
try {
    if (localStorage.getItem('gdd')) {
        config = Object.assign(config, JSON.parse(localStorage.getItem('gdd')));
    };
} catch (e) {
    console.error('[gdd] load config failed', e);
};
const enfi = new Enfi(["zh", "en"], config.lang);
const SEG_SIZE = 1024 * 1024;
function compat_missing() {
    const miss = [];
    if ('isSecureContext' in window && !window.isSecureContext) miss.push('SecureContext');
    if (!('showDirectoryPicker' in window)) miss.push('showDirectoryPicker');
    if (typeof FileSystemDirectoryHandle !== 'undefined' && !('getFileHandle' in FileSystemDirectoryHandle.prototype)) miss.push('getFileHandle');
    if (typeof FileSystemFileHandle !== 'undefined' && !('createWritable' in FileSystemFileHandle.prototype)) miss.push('createWritable');
    if (!('fetch' in window)) miss.push('fetch');
    if (!('XMLHttpRequest' in window)) miss.push('XMLHttpRequest');
    if (!('Blob' in window)) miss.push('Blob');
    if (!('Promise' in window)) miss.push('Promise');
    if (!('requestAnimationFrame' in window)) miss.push('requestAnimationFrame');
    return miss;
};
const compat_list = compat_missing();
const api_supported = compat_list.length === 0;
if (api_supported) {
    $('m3e-dialog').removeAttr('open');
} else {
    console.warn('[gdd] unsupported APIs:', compat_list.join(', '));
    document.querySelectorAll('.compat-missing').forEach(el => el.textContent = compat_list.join(', '));
};

var is_downloading = false;
var file_list = [];
var selected_files = [];
var selected_total_bytes = [];
var downloaded_files = [];
var downloaded_bytes = {
    last_frame_bytes: 0,
    current_frame_bytes: 0,
    frame_delta_bytes: 0,
    last_frame_ts: 0,
    speed: 0,
};
var dl_threads = [];
var repo_info = null;
var file_cb = {};
var pending_src = config.src === 'jsdeliver' ? 'jsdeliver' : 'github';
var used_file_paths = new Set();
const e_list = $('m3e-action-list')[0];

function t(zh, en) {
    return enfi.getLanguage() === 'en' ? en : zh;
};
function snack(zh, en) {
    if (window.M3eSnackbar) {
        M3eSnackbar.open(t(zh, en), {duration: 10000});
    };
};
function snack_raw(msg) {
    if (window.M3eSnackbar) {
        M3eSnackbar.open(msg, {duration: 10000});
    };
};
function clamp_num(v, min, max, fallback) {
    v = parseInt(v);
    return isNaN(v) ? fallback : Math.min(max, Math.max(min, v));
};
function fmt_size(b) {
    b = Math.max(0, Math.round(b || 0));
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
    let u = 0;
    while (b >= 1024 && u < units.length - 1) {
        b /= 1024;
        u++;
    };
    return (u === 0 ? b : (Math.round(b * 10) / 10).toString().replace(/\.0$/, '')) + ' ' + units[u];
};
function prefixed(base, url) {
    return (base || '').replace(/\/+$/, '') + url;
};
function enc_path(p) {
    return p.split('/').map(encodeURIComponent).join('/');
};
function dec_seg(s) {
    try {
        return decodeURIComponent(s);
    } catch (e) {
        return s;
    };
};
function cb_checked(cb) {
    // shortcut: 组件切换的是 checked 属性，升级后以属性为准，否则 attribute 残留会误读
    if ('checked' in cb) return !!cb.checked;
    return cb.hasAttribute('checked');
};
function cb_set(cb, on) {
    cb.removeAttribute('indeterminate');
    if ('indeterminate' in cb) cb.indeterminate = false;
    if (on) {
        cb.setAttribute('checked', '');
    } else {
        cb.removeAttribute('checked');
    };
    if ('checked' in cb) cb.checked = on;
};
function sync_folder(item) {
    const cb = item.querySelector(':scope > m3e-checkbox');
    const cbs = [...item.querySelectorAll('m3e-list-action > m3e-checkbox')];
    if (!cb || !cbs.length) return;
    const n = cbs.filter(cb_checked).length;
    if (n === cbs.length) {
        cb_set(cb, true);
    } else if (n === 0) {
        cb_set(cb, false);
    } else {
        cb.removeAttribute('checked');
        if ('checked' in cb) cb.checked = false;
        cb.setAttribute('indeterminate', '');
        if ('indeterminate' in cb) cb.indeterminate = true;
    };
};
function sync_parents(item) {
    let el = item.parentElement;
    while (el && el !== e_list) {
        if (el.tagName === 'M3E-EXPANDABLE-LIST-ITEM') sync_folder(el);
        el = el.parentElement;
    };
};
function refresh_dl_btn() {
    const btn = $('.input-bar > m3e-button')[0];
    if (Object.values(file_cb).some(cb_checked)) {
        btn.removeAttribute('disabled');
    } else {
        btn.setAttribute('disabled', '');
    };
};
function on_cb_change(e) {
    const cb = e.currentTarget;
    const item = cb.parentElement;
    if (item.tagName === 'M3E-LIST-ACTION') {
        sync_parents(item);
    } else {
        const on = cb_checked(cb);
        item.querySelectorAll('m3e-checkbox').forEach(c => {
            if (c !== cb) cb_set(c, on);
        });
        cb_set(cb, on);
    };
    refresh_dl_btn();
};

function parse_url(raw) {
    raw = (raw || '').trim();
    let m = raw.match(/^https?:\/\/raw\.githubusercontent\.com\/([^/\s]+)\/([^/\s]+)\/([^/\s]+)\/(.+)$/i);
    if (m) {
        return { owner: m[1], repo: m[2], branch: m[3], subpath: '', file: m[4].split('/').map(dec_seg).join('/') };
    };
    m = raw.match(/^https?:\/\/(?:www\.)?github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?(?:\/(.*))?$/i);
    if (m) {
        const rest = (m[3] || '').split('/').filter(Boolean).map(dec_seg);
        if (!rest.length) return { owner: m[1], repo: m[2], branch: '', subpath: '', file: '' };
        if (rest[0] === 'tree' && rest.length > 1) return { owner: m[1], repo: m[2], branch: rest[1], subpath: rest.slice(2).join('/'), file: '' };
        if (rest[0] === 'blob' && rest.length > 2) return { owner: m[1], repo: m[2], branch: rest[1], subpath: '', file: rest.slice(2).join('/') };
        return null;
    };
    m = raw.match(/^([^/\s]+)\/([^/\s]+?)(?:\.git)?$/);
    if (m) return { owner: m[1], repo: m[2], branch: '', subpath: '', file: '' };
    return null;
};
function match_sub(f, info) {
    if (info.file) return f.path === info.file;
    return !info.subpath || f.path.startsWith(info.subpath + '/');
};
function rel_path(p, info) {
    if (info.file) return p.split('/').pop();
    return info.subpath ? p.slice(info.subpath.length + 1) : p;
};
function walk_jsd(nodes, prefix, out) {
    for (const n of nodes || []) {
        const p = prefix ? prefix + '/' + n.name : n.name;
        if (n.type === 'directory') {
            walk_jsd(n.files, p, out);
        } else {
            out.push({ path: p, size: n.size || 0 });
        };
    };
};
async function fetch_json(url, github) {
    const opt = {};
    if (github && config.pit && !config.ghurl) {
        opt.headers = { Authorization: 'Bearer ' + config.pit, Accept: 'application/vnd.github+json' };
    };
    const res = await fetch(url, opt);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
};
async function get_dirlist() {
    if (is_downloading) return;
    const info = parse_url($('m3e-search-bar input').val());
    if (!info) {
        snack('链接格式不正确，请粘贴 github.com 仓库或目录链接', 'Invalid URL, paste a github.com repository or directory link');
        return;
    };
    const btn = $('.input-bar > div > :nth-child(2)');
    btn.attr('disabled', '');
    try {
        let files = [];
        if (config.src === 'jsdeliver') {
            const ver = info.branch || 'HEAD';
            const data = await fetch_json(prefixed(config.jsd_url, 'https://data.jsdelivr.com/v1/packages/gh/' + info.owner + '/' + info.repo + '@' + encodeURIComponent(ver)), false);
            files = [];
            walk_jsd(Array.isArray(data) ? data : data.files, '', files);
        } else {
            if (!info.branch) {
                const repo = await fetch_json(prefixed(config.ghurl, 'https://api.github.com/repos/' + info.owner + '/' + info.repo), true);
                info.branch = repo.default_branch;
            };
            const data = await fetch_json(prefixed(config.ghurl, 'https://api.github.com/repos/' + info.owner + '/' + info.repo + '/git/trees/' + encodeURIComponent(info.branch) + '?recursive=1'), true);
            files = data.tree.filter(x => x.type === 'blob').map(x => ({ path: x.path, size: x.size || 0 }));
            if (data.truncated) {
                console.warn('[gdd] directory listing truncated');
                snack('目录过大，结果可能不完整', 'Directory too large, results may be incomplete');
            };
        };
        repo_info = info;
        file_list = files.filter(f => match_sub(f, info)).map(f => ({ path: f.path, rel: rel_path(f.path, info), size: f.size }));
        if (!file_list.length) snack('该目录下没有文件', 'No files in this directory');
        gen_dirlist();
        refresh_dl_btn();
    } catch (e) {
        console.error('[gdd] get_dirlist failed', e);
        snack('获取目录列表失败：' + e.message, 'Failed to get directory list: ' + e.message);
    } finally {
        btn.removeAttr('disabled');
    };
};
function render_file(f) {
    const act = document.createElement('m3e-list-action');
    act.dataset.path = f.path;
    const cb = document.createElement('m3e-checkbox');
    cb.setAttribute('checked', '');
    cb.slot = 'leading';
    act.appendChild(cb);
    file_cb[f.path] = cb;
    const ov = document.createElement('span');
    ov.slot = 'overline';
    ov.textContent = fmt_size(f.size);
    act.appendChild(ov);
    act.appendChild(document.createTextNode(f.rel.split('/').pop()));
    const circ = document.createElement('m3e-circular-progress-indicator');
    circ.setAttribute('variant', 'wavy');
    circ.setAttribute('value', '0');
    circ.slot = 'trailing';
    circ.style.display = 'none';
    act.appendChild(circ);
    return act;
};
function render_folder(name, node, open) {
    const item = document.createElement('m3e-expandable-list-item');
    if (open) item.setAttribute('open', '');
    const cb = document.createElement('m3e-checkbox');
    cb.setAttribute('checked', '');
    cb.slot = 'leading';
    item.appendChild(cb);
    item.appendChild(document.createTextNode(name));
    const box = document.createElement('div');
    box.slot = 'items';
    box.style.paddingLeft = '1rem';
    for (const [dname, child] of [...node.folders].sort((a, b) => a[0].localeCompare(b[0]))) {
        box.appendChild(render_folder(dname, child, false));
    };
    for (const f of [...node.files].sort((a, b) => a.rel.localeCompare(b.rel))) {
        box.appendChild(render_file(f));
    };
    item.appendChild(box);
    return item;
};
function gen_dirlist() {
    e_list.innerHTML = '';
    file_cb = {};
    const tree = { folders: new Map(), files: [] };
    for (const f of file_list) {
        let node = tree;
        for (const dir of f.rel.split('/').slice(0, -1)) {
            if (!node.folders.has(dir)) node.folders.set(dir, { folders: new Map(), files: [] });
            node = node.folders.get(dir);
        };
        node.files.push(f);
    };
    const root_label = repo_info.file ? repo_info.file.split('/').pop() : (repo_info.subpath ? repo_info.subpath.split('/').pop() : repo_info.owner + '/' + repo_info.repo);
    e_list.appendChild(render_folder(root_label, tree, true));
    e_list.querySelectorAll('m3e-checkbox').forEach(cb => {
        cb.addEventListener('change', on_cb_change);
        if (cb.parentElement.tagName === 'M3E-EXPANDABLE-LIST-ITEM') {
            cb.addEventListener('click', (e) => e.stopPropagation());
        };
    });
    e_list.querySelectorAll('m3e-expandable-list-item').forEach(sync_folder);
};

function file_url(f) {
    if (config.src === 'jsdeliver') {
        return prefixed(config.jsd_url, 'https://cdn.jsdelivr.net/gh/' + repo_info.owner + '/' + repo_info.repo + '@' + encodeURIComponent(repo_info.branch || 'HEAD') + '/' + enc_path(f.path));
    };
    return prefixed(config.ghurl, 'https://raw.githubusercontent.com/' + repo_info.owner + '/' + repo_info.repo + '/' + enc_path(repo_info.branch) + '/' + enc_path(f.path));
};
function add_bytes(task, d) {
    downloaded_bytes.frame_delta_bytes += d;
    downloaded_bytes.current_frame_bytes += d;
    task.received += d;
};
function dl_chunk(task, seg) {
    return new Promise((resolve, reject) => {
        const attempt = (n) => {
            if (task.failed) return;
            if (task.body) {
                resolve(task.body.slice(seg.start, seg.end + 1));
                return;
            };
            const xhr = new XMLHttpRequest();
            task.xhrs.add(xhr);
            xhr.open('GET', task.url);
            if (seg.start > 0 || seg.end < task.size - 1) {
                xhr.setRequestHeader('Range', 'bytes=' + seg.start + '-' + seg.end);
            };
            if (config.src === 'github' && config.pit && !config.ghurl) {
                xhr.setRequestHeader('Authorization', 'Bearer ' + config.pit);
            };
            xhr.responseType = 'arraybuffer';
            xhr.onprogress = (e) => {
                if (task.body || task.failed || !e.lengthComputable) return;
                const d = e.loaded - seg.loaded;
                if (d > 0) {
                    seg.loaded = e.loaded;
                    add_bytes(task, d);
                };
            };
            const fail = () => {
                task.xhrs.delete(xhr);
                if (task.body) {
                    resolve(task.body.slice(seg.start, seg.end + 1));
                    return;
                };
                if (n <= 3) {
                    add_bytes(task, -seg.loaded);
                    seg.loaded = 0;
                    setTimeout(() => attempt(n + 1), 300 * n);
                } else {
                    console.error('[gdd] chunk download failed:', task.rel, 'status', xhr.status, 'attempt', n);
                    task.failed = true;
                    for (const x of [...task.xhrs]) x.abort();
                    reject(new Error(t('下载失败：' + task.rel, 'Download failed: ' + task.rel)));
                };
            };
            xhr.onerror = fail;
            xhr.ontimeout = fail;
            xhr.onabort = () => {
                task.xhrs.delete(xhr);
                if (task.body) {
                    resolve(task.body.slice(seg.start, seg.end + 1));
                } else {
                    reject(new Error('Aborted'));
                };
            };
            xhr.onload = () => {
                task.xhrs.delete(xhr);
                const data = xhr.response;
                if (xhr.status === 200 && (seg.start > 0 || seg.end < task.size - 1) && !task.body) {
                    task.body = data;
                    let others = 0;
                    for (const s of task.segs) {
                        if (s !== seg) {
                            others += s.loaded;
                            s.loaded = 0;
                        };
                    };
                    if (others) add_bytes(task, -others);
                    add_bytes(task, task.size - seg.loaded);
                    seg.loaded = task.size;
                    for (const x of [...task.xhrs]) x.abort();
                    resolve(data.slice(seg.start, seg.end + 1));
                    return;
                };
                if ((xhr.status === 200 || xhr.status === 206) && data) {
                    add_bytes(task, (xhr.status === 206 ? seg.len : data.byteLength) - seg.loaded);
                    seg.loaded = seg.len;
                    resolve(xhr.status === 206 ? data : data.slice(seg.start, seg.end + 1));
                } else {
                    fail();
                };
            };
            xhr.send();
        };
        attempt(1);
    });
};
async function dl_file(task) {
    const parts = new Array(task.segs.length);
    let next = 0;
    const worker = async () => {
        for (;;) {
            if (task.body) {
                while (next < task.segs.length) {
                    const i = next++;
                    if (parts[i] === undefined) parts[i] = task.body.slice(task.segs[i].start, task.segs[i].end + 1);
                };
                return;
            };
            if (next >= task.segs.length) return;
            const i = next++;
            parts[i] = await dl_chunk(task, task.segs[i]);
        };
    };
    await Promise.all(Array.from({ length: Math.min(task.concurrency, task.segs.length) }, worker));
    return new Blob(parts);
};
function make_task(f) {
    const single = config.src === 'jsdeliver';
    const segs = [];
    const seg_len = single ? f.size : SEG_SIZE;
    for (let s = 0; s < f.size; s += seg_len) {
        const e = Math.min(f.size - 1, s + seg_len - 1);
        segs.push({ start: s, end: e, len: e - s + 1, loaded: 0 });
    };
    const cb = file_cb[f.path];
    return {
        file: f,
        rel: f.rel,
        size: f.size,
        segs: segs,
        concurrency: single ? 1 : clamp_num(config.max_parallel_chunk, 1, 64, 1),
        xhrs: new Set(),
        body: null,
        received: 0,
        url: file_url(f),
        cb: cb,
        circ: cb.parentElement.querySelector('m3e-circular-progress-indicator')
    };
};
function safe_name(name) {
    let s = String(name).replace(/[/\\:*?"<>|\u0000-\u001F\u007F-\u009F]/g, '_').replace(/^\s+/, '_').replace(/[.\s]+$/, '_');
    if (!s || s === '.' || s === '..') s = '_';
    if (/^(con|prn|aux|nul|conin\$|conout\$|com\d|lpt\d)$/i.test(s.split('.')[0].replace(/[\s.]+$/, ''))) s = '_' + s;
    const enc = new TextEncoder();
    if (enc.encode(s).length > 255) {
        let cut = '';
        let bytes = 0;
        for (const ch of s) {
            const n = enc.encode(ch).length;
            if (bytes + n > 255) break;
            cut += ch;
            bytes += n;
        };
        s = cut.replace(/[.\s]+$/, '_') || '_';
    };
    return s;
};
async function get_child_dir(parent, name, rel) {
    const cands = [...new Set([name, name + '_', name.replace(/\./g, '_')])];
    let last_err;
    for (const cand of cands) {
        try {
            return await parent.getDirectoryHandle(cand, { create: true });
        } catch (e) {
            last_err = e;
            console.error('[gdd] create directory failed:', rel, 'as', JSON.stringify(cand), e);
        };
    };
    throw last_err;
};
async function write_file(dir_handle, rel, blob) {
    const parts = rel.split('/').map(safe_name);
    let dir = dir_handle;
    for (const name of parts.slice(0, -1)) {
        dir = await get_child_dir(dir, name, rel);
    };
    const fname = parts[parts.length - 1];
    const dirkey = parts.slice(0, -1).join('/');
    // shortcut: Chromium rejects local file names whose types are in its dangerous list (e.g. .manifest), retry with altered names
    const cands = [...new Set([fname, fname + '_', fname.replace(/\./g, '_'), '_' + fname.replace(/\./g, '_')])];
    let last_err;
    for (const cand of cands) {
        const dot = cand.lastIndexOf('.');
        const stem = dot > 0 ? cand.slice(0, dot) : cand;
        const ext = dot > 0 ? cand.slice(dot) : '';
        let name2 = cand;
        let key = dirkey + '/' + name2;
        let i = 1;
        while (used_file_paths.has(key)) {
            name2 = stem + ' (' + i++ + ')' + ext;
            key = dirkey + '/' + name2;
        };
        try {
            const handle = await dir.getFileHandle(name2, { create: true });
            const writable = await handle.createWritable();
            try {
                await writable.write(blob);
                await writable.close();
            } catch (e) {
                try { if (writable.abort) await writable.abort(); } catch (ignored) {};
                throw e;
            };
            used_file_paths.add(key);
            return;
        } catch (e) {
            last_err = e;
            console.error('[gdd] write failed:', rel, 'as', JSON.stringify(name2), e);
        };
    };
    throw last_err;
};
function set_ui_disabled(on) {
    e_list.querySelectorAll('m3e-checkbox').forEach(c => on ? c.setAttribute('disabled', '') : c.removeAttribute('disabled'));
    $('.input-bar > div > m3e-button, .input-bar > div > m3e-icon-button, .input-bar > m3e-button').each(function () {
        on ? $(this).attr('disabled', '') : $(this).removeAttr('disabled');
    });
    $('m3e-search-bar input').prop('disabled', on);
};
function tick(now) {
    if (now - downloaded_bytes.last_frame_ts >= 1000) {
        const dt = now - downloaded_bytes.last_frame_ts;
        downloaded_bytes.speed = Math.max(0, downloaded_bytes.frame_delta_bytes) / dt * 1000;
        downloaded_bytes.last_frame_bytes = downloaded_bytes.current_frame_bytes;
        downloaded_bytes.frame_delta_bytes = 0;
        downloaded_bytes.last_frame_ts = now;
        $('.p-speed').text(fmt_size(downloaded_bytes.speed) + '/s');
    };
    $('.progress > m3e-linear-progress-indicator').attr('value', Math.min(100, Math.max(0, downloaded_bytes.current_frame_bytes / (selected_total_bytes || 1) * 100)));
    $('.p-count').text(downloaded_files.length + ' / ' + dl_threads.length);
    $('.p-size').text(fmt_size(downloaded_bytes.current_frame_bytes) + ' / ' + fmt_size(selected_total_bytes));
    for (const tk of dl_threads) {
        if (tk.circ) tk.circ.setAttribute('value', tk.size ? Math.min(100, tk.received / tk.size * 100) : 100);
    };
    if (is_downloading) requestAnimationFrame(tick);
};
async function dl_files() {
    if (is_downloading) return;
    if (!api_supported) {
        $('m3e-dialog').attr('open', '');
        snack_raw(t('你的浏览器可能不支持这个网站，缺少：' + compat_list.join(', '), 'Your browser may not support this website, missing: ' + compat_list.join(', ')));
        return;
    };
    selected_files = file_list.filter(f => file_cb[f.path] && cb_checked(file_cb[f.path]));
    if (!selected_files.length) {
        snack('请先选择文件', 'Select files first');
        return;
    };
    let dir;
    try {
        dir = await showDirectoryPicker();
    } catch (e) {
        if (e.name !== 'AbortError') {
            console.error('[gdd] showDirectoryPicker failed', e);
            snack('无法打开目录选择器：' + e.message, 'Could not open directory picker: ' + e.message);
        };
        return;
    };
    is_downloading = true;
    used_file_paths = new Set();
    downloaded_files = [];
    downloaded_bytes = {
        last_frame_bytes: 0,
        current_frame_bytes: 0,
        frame_delta_bytes: 0,
        last_frame_ts: performance.now(),
        speed: 0,
    };
    dl_threads = selected_files.map(make_task);
    selected_total_bytes = dl_threads.reduce((s, tk) => s + tk.size, 0);
    set_ui_disabled(true);
    $('.progress').css('display', 'flex');
    for (const tk of dl_threads) tk.circ.style.display = '';
    requestAnimationFrame(tick);
    try {
        let next = 0;
        const failed_files = [];
        const file_worker = async () => {
            while (next < dl_threads.length) {
                const tk = dl_threads[next++];
                try {
                    const blob = await dl_file(tk);
                    await write_file(dir, tk.rel, blob);
                    downloaded_files.push(tk);
                    cb_set(tk.cb, false);
                    sync_parents(tk.cb.parentElement);
                } catch (e) {
                    console.error('[gdd] file download failed:', tk.rel, e);
                    failed_files.push(tk.rel);
                };
            };
        };
        const fc = Math.min(clamp_num(config.max_parallel_file, 1, 10, 1), dl_threads.length);
        await Promise.all(Array.from({ length: fc }, file_worker));
        if (failed_files.length) {
            const names = failed_files.slice(0, 3).join(', ') + (failed_files.length > 3 ? '…' : '');
            snack_raw(t('下载完成，失败 ' + failed_files.length + ' 个文件：' + names, 'Download complete, ' + failed_files.length + ' file(s) failed: ' + names));
        } else {
            snack('下载完成', 'Download complete');
        };
    } catch (e) {
        console.error('[gdd] download failed', e);
        snack('下载失败：' + (e && e.message ? e.message : e), 'Download failed: ' + (e && e.message ? e.message : e));
    } finally {
        is_downloading = false;
        for (const tk of dl_threads) tk.circ.style.display = 'none';
        set_ui_disabled(false);
        refresh_dl_btn();
        $('.progress').css('display', 'none');
    };
};

function slider_value(id) {
    const th = document.querySelector('#' + id + ' m3e-slider-thumb');
    return th ? parseInt(th.getAttribute('value')) : NaN;
};
function apply_src_ui() {
    document.querySelectorAll('#src-group > m3e-button').forEach(b => {
        const on = b.dataset.src === pending_src;
        if (on) {
            b.setAttribute('selected', '');
        } else {
            b.removeAttribute('selected');
        };
        if ('selected' in b) b.selected = on;
    });
    src_visibility();
};
function src_visibility() {
    const gh = pending_src === 'github';
    $('#ghpit').closest('m3e-form-field').css('display', gh ? '' : 'none');
    $('#ghurl').closest('m3e-form-field').css('display', gh ? '' : 'none');
    $('#jsdurl').closest('m3e-form-field').css('display', gh ? 'none' : '');
};
function apply_config_ui() {
    $('#ghpit').val(config.pit || '');
    $('#ghurl').val(config.ghurl || '');
    $('#jsdurl').val(config.jsd_url || '');
    document.querySelector('#chunk-slider m3e-slider-thumb').setAttribute('value', clamp_num(config.max_parallel_chunk, 1, 64, 1));
    document.querySelector('#file-slider m3e-slider-thumb').setAttribute('value', clamp_num(config.max_parallel_file, 1, 10, 1));
    apply_src_ui();
};

$('.input-bar > div > :nth-child(1)').on('click', () => {
    enfi.setLanguage(enfi.getLanguage() === 'zh' ? 'en' : 'zh');
    config.lang = enfi.getLanguage();
    try {
        localStorage.setItem('gdd', JSON.stringify(config));
    } catch (e) {
        console.error('[gdd] save config failed', e);
    };
});
$('.input-bar > div > :nth-child(2)').on('click', get_dirlist);
$('.input-bar > div > :nth-child(3)').on('click', () => $('m3e-bottom-sheet').attr('open', true));
$('.input-bar > m3e-button').on('click', dl_files);
$('m3e-search-bar input').on('keydown', (e) => {
    if (e.key === 'Enter') get_dirlist();
});
// shortcut: 组件在 click 时自行切换 selected，这里的 click 先行会与之冲突，故只听 change 后结果
$('#src-group').on('change', function (e) {
    const b = e.target;
    if (b.dataset && b.dataset.src && ('selected' in b ? b.selected : b.hasAttribute('selected'))) {
        pending_src = b.dataset.src;
        src_visibility();
    };
});
$('.set-content > m3e-button').on('click', () => {
    config.src = pending_src;
    config.pit = $('#ghpit').val().trim();
    config.ghurl = $('#ghurl').val().trim();
    config.jsd_url = $('#jsdurl').val().trim();
    config.max_parallel_chunk = clamp_num(slider_value('chunk-slider'), 1, 64, config.max_parallel_chunk);
    config.max_parallel_file = clamp_num(slider_value('file-slider'), 1, 10, config.max_parallel_file);
    try {
        localStorage.setItem('gdd', JSON.stringify(config));
    } catch (e) {
        console.error('[gdd] save config failed', e);
    };
    $('m3e-bottom-sheet').removeAttr('open');
});
apply_config_ui();
