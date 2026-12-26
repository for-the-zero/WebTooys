const el = (id) => document.getElementById(id);
const SPEED_MIN = 60;
const SPEED_MAX = 50000;

const App = {
    words: [],
    segments: [],
    originalText: '',
    currentIndex: 0,
    isPlaying: false,
    isFinished: false,
    mode: 'word',
    speed: 300,
    bionic: true,
    bionicStrength: 45,
    timer: null,
    segmenter: null,
    sourceTab: 'text',
    source: null,
    busy: false,
    followStream: true,
    renderedCount: 0,
    streamPos: 0,
    speedDebounce: null,
    countDebounce: null,
    toastTimer: null,

    init() {
        this.initSegmenter();
        this.bindEvents();
        this.loadColors();
        this.loadPrefs();
        this.setMode(this.mode);
        this.updateTextCount();
        this.updateStartState();
    },

    initSegmenter() {
        try {
            if (window.Intl && Intl.Segmenter) {
                this.segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
            }
        } catch (e) {
            this.segmenter = null;
        }
    },

    bindEvents() {
        el('start-btn').addEventListener('click', () => this.startReading());
        el('pause-btn').addEventListener('click', () => this.togglePause());
        el('stop-btn').addEventListener('click', () => this.stopReading());
        el('restart-btn').addEventListener('click', () => this.restart());

        document.querySelectorAll('.source-tab').forEach(tab => {
            tab.addEventListener('click', () => this.switchSourceTab(tab.dataset.source));
        });
        document.querySelectorAll('.mode-btn').forEach(btn => {
            btn.addEventListener('click', () => this.setMode(btn.dataset.mode));
        });

        el('bionic-toggle').addEventListener('change', (e) => this.setBionic(e.target.checked));
        el('reader-bionic').addEventListener('click', () => this.setBionic(!this.bionic));
        el('bionic-strength').addEventListener('input', (e) => this.setBionicStrength(Number(e.target.value)));

        el('text-input').addEventListener('input', () => {
            this.updateStartState();
            clearTimeout(this.countDebounce);
            this.countDebounce = setTimeout(() => this.updateTextCount(), 200);
        });

        const dz = el('dropzone');
        dz.addEventListener('click', () => el('file-input').click());
        dz.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                el('file-input').click();
            }
        });
        dz.addEventListener('dragover', (e) => {
            e.preventDefault();
            dz.classList.add('drag');
        });
        dz.addEventListener('dragleave', () => dz.classList.remove('drag'));
        dz.addEventListener('drop', (e) => {
            e.preventDefault();
            dz.classList.remove('drag');
            this.handleFile(e.dataTransfer.files[0]);
        });
        window.addEventListener('dragover', (e) => e.preventDefault());
        window.addEventListener('drop', (e) => e.preventDefault());
        el('file-input').addEventListener('change', (e) => this.handleFile(e.target.files[0]));
        el('file-remove').addEventListener('click', () => this.removeFile());

        el('chapter-filter').addEventListener('input', (e) => this.renderChapterList(e.target.value));
        el('chapters-all').addEventListener('click', () => this.setAllChapters(true));
        el('chapters-none').addEventListener('click', () => this.setAllChapters(false));
        el('chapter-list').addEventListener('change', (e) => {
            const cb = e.target.closest('input[type="checkbox"]');
            if (!cb || !this.source || !this.source.chapters) return;
            const ch = this.source.chapters[Number(cb.dataset.index)];
            if (!ch) return;
            ch.selected = cb.checked;
            cb.closest('.chapter-item').classList.toggle('off', !ch.selected);
            this.updateChapterSummary();
            this.updateStartState();
        });

        el('speed-slider').addEventListener('input', (e) => this.setSpeed(this.sliderToSpeed(Number(e.target.value)), 'setup'));
        el('reader-speed').addEventListener('input', (e) => this.setSpeed(this.sliderToSpeed(Number(e.target.value)), 'reader'));
        el('progress-slider').addEventListener('input', (e) => this.seek(Number(e.target.value)));

        el('bg-color').addEventListener('input', (e) => {
            document.documentElement.style.setProperty('--bg-color', e.target.value);
            this.saveColors();
        });
        el('text-color').addEventListener('input', (e) => {
            document.documentElement.style.setProperty('--text-color', e.target.value);
            this.saveColors();
        });
        el('color-reset').addEventListener('click', () => this.resetColors());

        el('stream-view').addEventListener('scroll', () => {
            const s = el('stream-view');
            this.followStream = s.scrollTop + s.clientHeight >= s.scrollHeight - 48;
        });

        document.addEventListener('keydown', (e) => this.onKey(e));
    },

    onKey(e) {
        if (el('reader-panel').classList.contains('hidden')) return;
        if (e.key === 'Escape') {
            this.stopReading();
            return;
        }
        const tag = (e.target.tagName || '').toLowerCase();
        if (tag === 'button' && (e.key === ' ' || e.key === 'Enter')) return;
        if ((tag === 'input' || tag === 'textarea') && e.key.startsWith('Arrow')) return;
        switch (e.key) {
            case ' ':
                e.preventDefault();
                this.togglePause();
                break;
            case 'ArrowLeft':
                e.preventDefault();
                this.seek(this.currentIndex - 1);
                break;
            case 'ArrowRight':
                e.preventDefault();
                this.seek(this.currentIndex + 1);
                break;
            case 'ArrowUp':
                e.preventDefault();
                this.setSpeed(this.speed * 1.15);
                break;
            case 'ArrowDown':
                e.preventDefault();
                this.setSpeed(this.speed / 1.15);
                break;
            case 'b':
            case 'B':
                this.setBionic(!this.bionic);
                break;
        }
    },

    /* ---------- Bionic 加粗 ---------- */

    syncBionicUI() {
        const root = document.documentElement;
        root.classList.toggle('bionic', this.bionic);
        root.style.setProperty('--bionic-dim', (100 - this.bionicStrength * 0.5) + '%');
        root.style.setProperty('--bionic-weight', this.bionicStrength < 34 ? 500 : (this.bionicStrength < 67 ? 600 : 700));
        el('bionic-toggle').checked = this.bionic;
        el('bionic-strength').value = this.bionicStrength;
        el('bionic-strength').disabled = !this.bionic;
        el('bionic-strength-value').textContent = this.bionicStrength;
        el('bionic-row').classList.toggle('off', !this.bionic);
        const btn = el('reader-bionic');
        btn.classList.toggle('active', this.bionic);
        btn.setAttribute('aria-pressed', String(this.bionic));
        btn.textContent = this.bionic ? '加粗 开' : '加粗 关';
    },

    setBionic(on) {
        this.bionic = !!on;
        this.syncBionicUI();
        this.savePrefs();
        this.toast(this.bionic ? '词首加粗已开启' : '词首加粗已关闭');
    },

    setBionicStrength(value) {
        this.bionicStrength = Math.min(100, Math.max(0, Math.round(value)));
        this.syncBionicUI();
        this.savePrefs();
    },

    savePrefs() {
        try {
            localStorage.setItem('reader-bionic', this.bionic ? '1' : '0');
            localStorage.setItem('reader-bionic-strength', String(this.bionicStrength));
        } catch (e) {
            /* 隐私模式下忽略 */
        }
    },

    loadPrefs() {
        let on = true;
        let strength = 45;
        try {
            on = localStorage.getItem('reader-bionic') !== '0';
            const s = parseInt(localStorage.getItem('reader-bionic-strength'), 10);
            if (!isNaN(s)) strength = s;
        } catch (e) {
            /* 使用默认值 */
        }
        this.bionic = on;
        this.bionicStrength = Math.min(100, Math.max(0, strength));
        this.syncBionicUI();
    },

    /* ---------- 文本来源 ---------- */

    switchSourceTab(tab) {
        this.sourceTab = tab;
        document.querySelectorAll('.source-tab').forEach(t => {
            t.classList.toggle('active', t.dataset.source === tab);
        });
        el('source-text').classList.toggle('hidden', tab !== 'text');
        el('source-file').classList.toggle('hidden', tab !== 'file');
        this.updateStartState();
    },

    getSourceText() {
        if (this.sourceTab === 'file' && this.source) {
            if (this.source.kind === 'txt') return this.source.text;
            return this.source.chapters.filter(c => c.selected).map(c => c.text).join('\n\n');
        }
        return el('text-input').value;
    },

    updateStartState() {
        el('start-btn').disabled = this.busy || !this.getSourceText().trim();
    },

    updateTextCount() {
        el('text-count').textContent = `${this.formatCount(this.estimateWords(el('text-input').value))} 词`;
    },

    setBusy(busy) {
        this.busy = busy;
        el('dropzone').classList.toggle('loading', busy);
        el('dz-title').textContent = busy ? '正在解析…' : '拖入文件，或点击选择';
        this.updateStartState();
    },

    async handleFile(file) {
        if (!file) return;
        const ext = (file.name.split('.').pop() || '').toLowerCase();
        if (ext !== 'txt' && ext !== 'epub') {
            this.toast('仅支持 TXT / EPUB 文件');
            el('file-input').value = '';
            return;
        }
        this.setBusy(true);
        try {
            if (ext === 'epub') {
                const chapters = await this.readEpubFile(file);
                this.source = { kind: 'epub', name: file.name, size: file.size, chapters };
            } else {
                const text = await this.readTxtFile(file);
                if (!text.trim()) throw new Error('文件内容为空');
                this.source = { kind: 'txt', name: file.name, size: file.size, text };
            }
            this.switchSourceTab('file');
            this.renderFileCard();
            this.toast('导入成功');
        } catch (err) {
            this.toast('导入失败：' + err.message);
        } finally {
            this.setBusy(false);
            el('file-input').value = '';
        }
    },

    removeFile() {
        this.source = null;
        el('file-card').classList.add('hidden');
        el('dropzone').classList.remove('hidden');
        el('chapter-filter').value = '';
        this.updateStartState();
    },

    renderFileCard() {
        const s = this.source;
        if (!s) return;
        el('dropzone').classList.add('hidden');
        el('file-card').classList.remove('hidden');
        el('file-badge').textContent = s.kind.toUpperCase();
        el('file-name').textContent = s.name;
        el('file-name').title = s.name;
        if (s.kind === 'epub') {
            const total = s.chapters.reduce((n, c) => n + c.count, 0);
            el('file-stats').textContent = `${this.formatBytes(s.size)} · ${s.chapters.length} 章 · 约 ${this.formatCount(total)} 词`;
            el('chapter-panel').classList.remove('hidden');
            el('chapter-filter').value = '';
            this.renderChapterList('');
            this.updateChapterSummary();
        } else {
            el('file-stats').textContent = `${this.formatBytes(s.size)} · 约 ${this.formatCount(this.estimateWords(s.text))} 词`;
            el('chapter-panel').classList.add('hidden');
        }
        this.updateStartState();
    },

    renderChapterList(filter) {
        if (!this.source || !this.source.chapters) return;
        const list = el('chapter-list');
        const q = (filter || '').trim().toLowerCase();
        const frag = document.createDocumentFragment();
        this.source.chapters.forEach((ch, i) => {
            if (q && !ch.title.toLowerCase().includes(q)) return;
            const label = document.createElement('label');
            label.className = 'chapter-item' + (ch.selected ? '' : ' off');
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = ch.selected;
            cb.dataset.index = i;
            const title = document.createElement('span');
            title.className = 'chapter-title';
            title.textContent = ch.title;
            title.title = ch.title;
            const count = document.createElement('span');
            count.className = 'chapter-count';
            count.textContent = this.formatCount(ch.count);
            label.append(cb, title, count);
            frag.append(label);
        });
        list.innerHTML = '';
        list.append(frag);
        if (!list.children.length) {
            list.innerHTML = '<div class="chapter-empty">无匹配章节</div>';
        }
    },

    setAllChapters(selected) {
        if (!this.source || !this.source.chapters) return;
        this.source.chapters.forEach(ch => { ch.selected = selected; });
        this.renderChapterList(el('chapter-filter').value);
        this.updateChapterSummary();
        this.updateStartState();
    },

    updateChapterSummary() {
        if (!this.source || !this.source.chapters) return;
        const total = this.source.chapters.length;
        const sel = this.source.chapters.filter(c => c.selected);
        const words = sel.reduce((n, c) => n + c.count, 0);
        el('chapter-summary').textContent = sel.length
            ? `已选 ${sel.length} / ${total} 章 · 约 ${this.formatCount(words)} 词`
            : `未选择章节（共 ${total} 章）`;
        el('chapter-summary').classList.toggle('warn', !sel.length);
    },

    /* ---------- 文件解析 ---------- */

    async readTxtFile(file) {
        const buf = await file.arrayBuffer();
        let text = new TextDecoder('utf-8').decode(buf);
        const bad = (text.match(/\uFFFD/g) || []).length;
        if (bad > 0 && bad / Math.max(text.length, 1) > 0.001) {
            try {
                text = new TextDecoder('gb18030').decode(buf);
            } catch (e) {
                /* 保留 UTF-8 结果 */
            }
        }
        return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    },

    findEntry(zip, path) {
        if (!path) return null;
        let entry = zip.file(path);
        if (!entry) {
            try {
                entry = zip.file(decodeURIComponent(path));
            } catch (e) {
                entry = null;
            }
        }
        return entry;
    },

    resolvePath(base, href) {
        let clean = (href || '').split('#')[0];
        try {
            clean = decodeURIComponent(clean);
        } catch (e) {
            /* 保留原样 */
        }
        if (!clean) return '';
        const joined = clean.startsWith('/') ? clean.slice(1) : base + clean;
        const out = [];
        for (const part of joined.split('/')) {
            if (!part || part === '.') continue;
            if (part === '..') out.pop();
            else out.push(part);
        }
        return out.join('/');
    },

    dirOf(path) {
        return path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';
    },

    extractDoc(html, parser) {
        const doc = parser.parseFromString(html, 'text/html');
        doc.querySelectorAll('script, style, rt, rp, svg, nav').forEach(n => n.remove());
        const heading = doc.querySelector('h1, h2, h3');
        let text = '';
        if (doc.body) {
            doc.body.querySelectorAll('br').forEach(n => n.replaceWith('\n'));
            doc.body.querySelectorAll('p, div, h1, h2, h3, h4, h5, h6, li, blockquote, section, article, figcaption, tr')
                .forEach(n => n.append('\n'));
            text = doc.body.textContent
                .replace(/\r/g, '')
                .replace(/[ \t\u00a0]+/g, ' ')
                .replace(/ *\n */g, '\n')
                .replace(/\n{3,}/g, '\n\n')
                .trim();
        }
        const title = (heading && heading.textContent.trim().replace(/\s+/g, ' ')) || (doc.title || '').trim();
        return { text, title };
    },

    async buildTocMap(zip, opf, manifest, opfDir, spineEl, parser) {
        const map = new Map();
        let navItem = null;
        for (const it of manifest.values()) {
            if (it.props.split(/\s+/).includes('nav')) {
                navItem = it;
                break;
            }
        }
        if (navItem) {
            const path = this.resolvePath(opfDir, navItem.href);
            const entry = this.findEntry(zip, path);
            if (entry) {
                const doc = parser.parseFromString(await entry.async('text'), 'text/html');
                const navDir = this.dirOf(path);
                let tocNav = null;
                for (const nav of doc.getElementsByTagName('nav')) {
                    const t = nav.getAttribute('epub:type')
                        || nav.getAttributeNS('http://www.idpf.org/2007/ops', 'type')
                        || '';
                    if (t.split(/\s+/).includes('toc')) {
                        tocNav = nav;
                        break;
                    }
                }
                if (!tocNav) tocNav = doc.getElementsByTagName('nav')[0];
                if (tocNav) {
                    for (const a of tocNav.getElementsByTagName('a')) {
                        const p = this.resolvePath(navDir, a.getAttribute('href') || '');
                        const label = a.textContent.trim().replace(/\s+/g, ' ');
                        if (p && label && !map.has(p)) map.set(p, label);
                    }
                }
            }
        }
        if (map.size) return map;
        const tocId = spineEl && spineEl.getAttribute('toc');
        const ncxItem = (tocId && manifest.get(tocId))
            || Array.from(manifest.values()).find(it => it.type === 'application/x-dtbncx+xml');
        if (ncxItem) {
            const path = this.resolvePath(opfDir, ncxItem.href);
            const entry = this.findEntry(zip, path);
            if (entry) {
                const doc = parser.parseFromString(await entry.async('text'), 'application/xml');
                const ncxDir = this.dirOf(path);
                for (const point of doc.getElementsByTagNameNS('*', 'navPoint')) {
                    const label = point.getElementsByTagNameNS('*', 'text')[0];
                    const content = point.getElementsByTagNameNS('*', 'content')[0];
                    if (!label || !content) continue;
                    const p = this.resolvePath(ncxDir, content.getAttribute('src') || '');
                    const text = label.textContent.trim().replace(/\s+/g, ' ');
                    if (p && text && !map.has(p)) map.set(p, text);
                }
            }
        }
        return map;
    },

    async readEpubFile(file) {
        if (typeof JSZip === 'undefined') throw new Error('EPUB 组件未加载，请检查网络后刷新');
        const zip = await JSZip.loadAsync(await file.arrayBuffer());
        const parser = new DOMParser();

        let opfPath = '';
        const containerEntry = this.findEntry(zip, 'META-INF/container.xml');
        if (containerEntry) {
            const cdoc = parser.parseFromString(await containerEntry.async('text'), 'application/xml');
            const rf = cdoc.getElementsByTagName('rootfile')[0];
            if (rf) opfPath = rf.getAttribute('full-path') || '';
        }
        if (!opfPath || !this.findEntry(zip, opfPath)) {
            const found = zip.file(/\.opf$/i);
            if (found.length) opfPath = found[0].name;
        }
        if (!opfPath) throw new Error('无法解析 EPUB 结构');
        try {
            opfPath = decodeURIComponent(opfPath);
        } catch (e) {
            /* 保留原样 */
        }
        const opfEntry = this.findEntry(zip, opfPath);
        if (!opfEntry) throw new Error('缺少 EPUB 索引文件');
        const opfDir = this.dirOf(opfPath);
        const opf = parser.parseFromString(await opfEntry.async('text'), 'application/xml');

        const manifest = new Map();
        for (const item of opf.getElementsByTagNameNS('*', 'item')) {
            manifest.set(item.getAttribute('id'), {
                href: item.getAttribute('href') || '',
                type: item.getAttribute('media-type') || '',
                props: item.getAttribute('properties') || ''
            });
        }
        const spineEl = opf.getElementsByTagNameNS('*', 'spine')[0];
        const spineIds = spineEl
            ? Array.from(spineEl.getElementsByTagNameNS('*', 'itemref')).map(r => r.getAttribute('idref'))
            : [];
        let entries = spineIds.map(id => manifest.get(id)).filter(it => it && /x?html/.test(it.type));
        if (!entries.length) {
            entries = Array.from(manifest.values()).filter(it => /x?html/.test(it.type));
        }
        if (!entries.length) throw new Error('EPUB 中没有内容文档');

        const tocMap = await this.buildTocMap(zip, opf, manifest, opfDir, spineEl, parser);
        const chapters = [];
        const seen = new Set();
        for (const it of entries) {
            const path = this.resolvePath(opfDir, it.href);
            if (!path || seen.has(path)) continue;
            seen.add(path);
            const entry = this.findEntry(zip, path);
            if (!entry) continue;
            const { text, title } = this.extractDoc(await entry.async('text'), parser);
            if (!text) continue;
            const fallback = path.split('/').pop().replace(/\.[^.]+$/, '');
            chapters.push({
                title: tocMap.get(path) || title || fallback,
                text,
                count: this.estimateWords(text),
                selected: true
            });
        }
        if (!chapters.length) throw new Error('EPUB 中没有可阅读的文本');
        return chapters;
    },

    /* ---------- 分词 ---------- */

    estimateWords(text) {
        const m = text.match(/[A-Za-z0-9]+|[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g);
        return m ? m.length : 0;
    },

    segmentText(text) {
        this.originalText = text;
        const raw = [];
        if (this.segmenter) {
            for (const s of this.segmenter.segment(text)) {
                raw.push({ text: s.segment, start: s.index, isWordLike: s.isWordLike });
            }
        } else {
            const re = /[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*|[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]|[^\sA-Za-z0-9\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;
            let m;
            while ((m = re.exec(text))) {
                raw.push({
                    text: m[0],
                    start: m.index,
                    isWordLike: /[A-Za-z0-9\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(m[0])
                });
            }
        }
        const tokens = [];
        for (const s of raw) {
            if (!/\S/.test(s.text)) continue;
            const last = tokens[tokens.length - 1];
            if (last && !s.isWordLike) {
                last.text += s.text;
                last.end = s.start + s.text.length;
            } else {
                tokens.push({ text: s.text, start: s.start, end: s.start + s.text.length });
            }
        }
        this.segments = tokens;
        return tokens.map(t => t.text);
    },

    getORPIndex(word) {
        const len = word.length;
        if (len <= 3) return 0;
        if (len <= 5) return 1;
        if (len <= 9) return 2;
        return 3;
    },

    pauseFactor(word) {
        if (/[。！？!?…]["'”』」）)]*$/.test(word)) return 2;
        if (/[，、；：,;:]["'”』」）)]*$/.test(word)) return 1.35;
        return 1;
    },

    /* ---------- 阅读控制 ---------- */

    startReading() {
        const text = this.getSourceText().trim();
        if (!text) {
            this.toast('请先输入或导入文本');
            return;
        }
        this.words = this.segmentText(text);
        if (!this.words.length) {
            this.toast('未能识别有效文本');
            return;
        }
        this.currentIndex = 0;
        this.isFinished = false;
        this.isPlaying = true;
        this.followStream = true;
        this.renderedCount = 0;
        this.streamPos = 0;
        el('reader-title').textContent = this.sourceTab === 'file' && this.source ? this.source.name : '输入文本';
        el('setup-panel').classList.add('hidden');
        el('reader-panel').classList.remove('hidden');
        const ps = el('progress-slider');
        ps.max = this.words.length - 1;
        ps.value = 0;
        el('reader-speed').value = this.speedToSlider(this.speed);
        el('reader-speed-value').textContent = this.speed;
        el('pause-btn').textContent = '暂停';
        this.syncBionicUI();
        this.updateDisplay();
        this.scheduleNext();
    },

    scheduleNext() {
        if (!this.isPlaying) return;
        const interval = 60000 / this.speed;
        const single = interval >= 30;
        const step = single ? 1 : Math.ceil(30 / interval);
        const delay = single
            ? interval * this.pauseFactor(this.words[this.currentIndex] || '')
            : step * interval;
        this.timer = setTimeout(() => {
            this.timer = null;
            if (this.currentIndex >= this.words.length - 1) {
                this.finish();
                return;
            }
            this.currentIndex = Math.min(this.words.length - 1, this.currentIndex + step);
            this.updateDisplay();
            this.scheduleNext();
        }, delay);
    },

    clearTimer() {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
    },

    resetTimer() {
        this.clearTimer();
        if (this.isPlaying) this.scheduleNext();
    },

    pause() {
        this.isPlaying = false;
        this.clearTimer();
        el('pause-btn').textContent = '继续';
    },

    resume() {
        if (this.isFinished) {
            this.restart();
            return;
        }
        this.isPlaying = true;
        el('pause-btn').textContent = '暂停';
        this.scheduleNext();
    },

    togglePause() {
        if (this.isPlaying) {
            this.pause();
        } else {
            this.resume();
        }
    },

    finish() {
        this.isPlaying = false;
        this.isFinished = true;
        this.clearTimer();
        el('pause-btn').textContent = '重读';
        this.updateTimeLeft();
        this.toast('阅读完成');
    },

    restart() {
        this.currentIndex = 0;
        this.isFinished = false;
        this.isPlaying = true;
        this.renderedCount = 0;
        this.followStream = true;
        el('pause-btn').textContent = '暂停';
        this.clearTimer();
        this.updateDisplay();
        this.scheduleNext();
    },

    stopReading() {
        this.isPlaying = false;
        this.clearTimer();
        el('reader-panel').classList.add('hidden');
        el('setup-panel').classList.remove('hidden');
        this.updateStartState();
    },

    seek(index) {
        if (!this.words.length) return;
        this.currentIndex = Math.min(this.words.length - 1, Math.max(0, index));
        this.isFinished = false;
        this.renderedCount = 0;
        this.followStream = true;
        el('pause-btn').textContent = this.isPlaying ? '暂停' : '继续';
        this.updateDisplay();
        if (this.isPlaying) this.resetTimer();
    },

    roundSpeed(v) {
        if (v < 1000) return Math.round(v / 10) * 10;
        if (v < 10000) return Math.round(v / 50) * 50;
        return Math.round(v / 100) * 100;
    },

    speedToSlider(speed) {
        return Math.round(1000 * Math.log(speed / SPEED_MIN) / Math.log(SPEED_MAX / SPEED_MIN));
    },

    sliderToSpeed(v) {
        return SPEED_MIN * Math.pow(SPEED_MAX / SPEED_MIN, v / 1000);
    },

    setSpeed(value, from) {
        this.speed = Math.min(SPEED_MAX, Math.max(SPEED_MIN, this.roundSpeed(value)));
        const pos = this.speedToSlider(this.speed);
        if (from !== 'setup') el('speed-slider').value = pos;
        if (from !== 'reader') el('reader-speed').value = pos;
        el('speed-value').textContent = this.speed;
        el('reader-speed-value').textContent = this.speed;
        this.updateTimeLeft();
        clearTimeout(this.speedDebounce);
        this.speedDebounce = setTimeout(() => {
            if (this.isPlaying) this.resetTimer();
        }, 120);
    },

    setMode(mode) {
        this.mode = mode;
        document.querySelectorAll('.mode-btn').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.mode === mode);
        });
        el('reader-bionic').classList.toggle('hidden', mode !== 'word');
        this.renderedCount = 0;
        if (!el('reader-panel').classList.contains('hidden')) this.updateDisplay();
    },

    /* ---------- 显示 ---------- */

    makeWordSpan(seg, animate) {
        const span = document.createElement('span');
        span.className = animate ? 'w new' : 'w';
        const text = seg.text;
        const n = Math.max(1, Math.ceil(text.length / 2));
        const b = document.createElement('b');
        b.textContent = text.slice(0, n);
        span.append(b);
        if (text.length > n) span.append(text.slice(n));
        return span;
    },

    renderStream() {
        const view = el('stream-view');
        const target = el('stream-text');
        const idx = this.currentIndex;
        if (this.renderedCount > idx + 1) {
            this.renderedCount = 0;
        }
        if (this.renderedCount === 0) {
            target.textContent = '';
            this.streamPos = 0;
        }
        if (this.renderedCount <= idx) {
            const animate = this.speed <= 1200 && this.renderedCount > 0;
            const frag = document.createDocumentFragment();
            for (let i = this.renderedCount; i <= idx; i++) {
                const seg = this.segments[i];
                if (!seg) break;
                if (seg.start > this.streamPos) {
                    frag.append(this.originalText.slice(this.streamPos, seg.start));
                }
                frag.append(this.makeWordSpan(seg, animate || (idx === 0 && i === 0)));
                this.streamPos = seg.end;
            }
            target.append(frag);
            this.renderedCount = idx + 1;
        }
        if (this.followStream) view.scrollTop = view.scrollHeight;
    },

    updateDisplay() {
        const total = this.words.length;
        el('progress-slider').value = this.currentIndex;
        el('progress-text').textContent = `${this.currentIndex + 1} / ${total}`;
        this.updateTimeLeft();
        const rsvp = el('rsvp-view');
        const stream = el('stream-view');
        if (this.mode === 'rsvp') {
            stream.classList.add('hidden');
            rsvp.classList.remove('hidden');
            const word = this.words[this.currentIndex] || '';
            const i = this.getORPIndex(word);
            rsvp.querySelector('.before').textContent = word.slice(0, i);
            rsvp.querySelector('.orp').textContent = word[i] || '';
            rsvp.querySelector('.after').textContent = word.slice(i + 1);
        } else {
            rsvp.classList.add('hidden');
            stream.classList.remove('hidden');
            this.renderStream();
        }
    },

    updateTimeLeft() {
        const total = this.words.length;
        const remain = Math.max(0, total - 1 - this.currentIndex);
        const mins = remain / this.speed;
        let text = '';
        if (total) {
            if (remain <= 0) text = '最后一个词';
            else if (mins < 1) text = '剩余 < 1 分钟';
            else text = `剩余约 ${Math.ceil(mins)} 分钟`;
        }
        el('time-left').textContent = text;
    },

    /* ---------- 颜色与工具 ---------- */

    saveColors() {
        try {
            localStorage.setItem('reader-bg', el('bg-color').value);
            localStorage.setItem('reader-text', el('text-color').value);
        } catch (e) {
            /* 隐私模式下忽略 */
        }
    },

    loadColors() {
        let bg = '#0f0f13';
        let text = '#e8e6e1';
        try {
            bg = localStorage.getItem('reader-bg') || bg;
            text = localStorage.getItem('reader-text') || text;
        } catch (e) {
            /* 使用默认值 */
        }
        el('bg-color').value = bg;
        el('text-color').value = text;
        document.documentElement.style.setProperty('--bg-color', bg);
        document.documentElement.style.setProperty('--text-color', text);
    },

    resetColors() {
        el('bg-color').value = '#0f0f13';
        el('text-color').value = '#e8e6e1';
        document.documentElement.style.setProperty('--bg-color', '#0f0f13');
        document.documentElement.style.setProperty('--text-color', '#e8e6e1');
        this.saveColors();
    },

    formatCount(n) {
        if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, '') + ' 万';
        return String(n);
    },

    formatBytes(n) {
        if (n < 1024) return n + ' B';
        if (n < 1024 * 1024) return Math.round(n / 1024) + ' KB';
        return (n / 1024 / 1024).toFixed(1) + ' MB';
    },

    toast(msg) {
        const t = el('toast');
        t.textContent = msg;
        t.classList.add('show');
        clearTimeout(this.toastTimer);
        this.toastTimer = setTimeout(() => t.classList.remove('show'), 2000);
    }
};

document.addEventListener('DOMContentLoaded', () => {
    App.init();
});