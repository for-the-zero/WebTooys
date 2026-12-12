class Enfi {
    constructor(langs, default_lang) {
        if (!Array.isArray(langs) || langs.length === 0) {
            throw new Error("Enfi: langs must be a non-empty array");
        };
        this.langs = [...new Set(langs)];
        this.originalAttributes = new WeakMap();
        this.style = document.createElement("style");
        this.style.dataset.enfi = "";
        document.head.appendChild(this.style);
        this.sheet = [...document.styleSheets].find(
            sheet => sheet.ownerNode === this.style
        );
        if (!this.sheet) {
            throw new Error("Enfi: stylesheet initialization failed");
        };
        this.installStyles();
        this.setLanguage(
            default_lang === undefined
                ? this.detectLanguage()
                : default_lang
        );

        if (document.readyState === "loading") {
            document.addEventListener(
                "DOMContentLoaded",
                () => this.refresh(),
                { once: true }
            );
        } else {
            this.refresh();
        };
    };

    installStyles() {
        this.sheet.insertRule(`
            html:not([data-enfi-lang]) [data-lang] {
                display: none !important;
            }
        `);
        for (const lang of this.langs) {
            this.sheet.insertRule(`
                html[data-enfi-lang="${lang}"]
                [data-lang]:not([data-lang="${lang}" i]) {
                    display: none !important;
                }
            `);
        };
    };

    detectLanguage() {
        const preferences = navigator.languages?.length
            ? navigator.languages
            : [navigator.language];
        for (const preference of preferences) {
            const normalized = preference.toLowerCase();
            let match = this.langs.find(
                lang => lang.toLowerCase() === normalized
            );
            if (match) return match;
            const base = normalized.split("-")[0];
            match = this.langs.find(
                lang => lang.toLowerCase() === base
            );
            if (match) return match;
            match = this.langs.find(
                lang => lang.toLowerCase().split("-")[0] === base
            );
            if (match) return match;
        };
        return this.langs[0];
    };

    setLanguage(lang) {
        const match = this.langs.find(
            item => item.toLowerCase() === String(lang).toLowerCase()
        );
        if (!match) {
            throw new Error(`Enfi: unsupported language "${lang}"`);
        };
        this.lang = match;
        const root = document.documentElement;
        root.dataset.enfiLang = match;
        root.lang = match;
        this.updateParentAttributes();
        return this;
    };
    
    getLanguage() {
        return this.lang;
    };

    getOriginalAttribute(element, name) {
        let attributes = this.originalAttributes.get(element);
        if (!attributes) {
            attributes = new Map();
            this.originalAttributes.set(element, attributes);
        };
        if (!attributes.has(name)) {
            attributes.set(
                name,
                element.hasAttribute(name)
                    ? element.getAttribute(name)
                    : null
            );
        };
        return attributes.get(name);
    };

    getTranslation(translations) {
        const entries = Object.entries(translations);
        const current = this.lang.toLowerCase();
        const base = current.split("-")[0];
        let match = entries.find(
            ([lang]) => lang.toLowerCase() === current
        );
        if (match) return match[1];
        match = entries.find(
            ([lang]) => lang.toLowerCase() === base
        );
        if (match) return match[1];
        match = entries.find(
            ([lang]) => lang.toLowerCase().split("-")[0] === base
        );

        return match?.[1];
    };

    updateParentAttributes() {
        const scripts = document.querySelectorAll(
            'script[type="application/json"][data-i18n-parent-attr]'
        );
        for (const script of scripts) {
            const parent = script.parentElement;
            if (!parent) continue;
            const config = JSON.parse(script.textContent);
            for (const [name, translations] of Object.entries(config)) {
                const attr = name.toLowerCase();
                if (
                    !/^[a-z_][a-z0-9_.:-]*$/i.test(attr) ||
                    /^on/i.test(attr) ||
                    attr === "srcdoc"
                ) {
                    throw new Error(`Enfi: invalid attribute "${name}"`);
                };
                const original = this.getOriginalAttribute(parent, attr);
                const value = this.getTranslation(translations);
                if (value === undefined) {
                    if (original === null) {
                        parent.removeAttribute(attr);
                    } else {
                        parent.setAttribute(attr, original);
                    };
                } else {
                    parent.setAttribute(attr, value);
                };
            };
        };
    };

    refresh() {
        this.updateParentAttributes();
        return this;
    };
};