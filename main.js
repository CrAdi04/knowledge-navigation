const { Plugin, ItemView, FuzzySuggestModal, TFile } = require("obsidian");

const VIEW_TYPE_KNOWLEDGE_NAVIGATION = "knowledge-navigation-view";

// Valoare specială: este afișată lista notițelor de nivel superior
const TOP_LEVEL = "*";

// Titlurile care încep cu "@" apar în arbore
const HEADING_MARK = /^\s*@/;

// Cât așteaptă pluginul după ultima modificare înainte să
// actualizeze linkurile unui titlu redenumit (în milisecunde)
const RENAME_DELAY = 3000;


/* ---------- Funcții comune ---------- */

// "@Header  1" -> "header 1" (fără @, fără caractere interzise în linkuri)
function normalizeHeading(text) {
    return String(text)
        .replace(/^\s*@\s*/, "")
        .replace(/[#|^\[\]]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();
}

// Toate [[linkurile]] dintr-un text (fără parantezele duble)
function extractLinks(text) {
    const links = [];
    const regex = /\[\[([^\]]+)\]\]/g;
    let match;

    while ((match = regex.exec(text)) !== null) links.push(match[1]);

    return links;
}

// "NOTE1#@header1|Alias" -> { filePart: "NOTE1", headingPart: "@header1" }
function splitLink(inner) {
    const main = inner.split("|")[0];
    const hash = main.indexOf("#");

    if (hash < 0) return { filePart: main.trim(), headingPart: "" };

    const parts = main.slice(hash + 1).split("#");

    return {
        filePart: main.slice(0, hash).trim(),
        headingPart: parts[parts.length - 1].trim()
    };
}

function sameSnapshot(a, b) {
    return a.length === b.length && a.every((item, i) => item.norm === b[i].norm);
}


/* ---------- Linkurile "parents::" ale titlurilor ---------- */

class HeadingLinks {

    constructor(plugin) {
        this.plugin = plugin;
        this.app = plugin.app;

        this.entries = new Map();     // cale -> [{ line, norm, links }]
        this.snapshots = new Map();   // cale -> [{ norm, raw }] (titlurile "@")
        this.parsed = new Set();      // căile deja citite
        this.pending = new Map();     // cale -> { base, timer }

        this.loading = false;
        this.reload = false;
    }

    getEntries(path) {
        return this.entries.get(path) || [];
    }

    dispose() {
        for (const pending of this.pending.values()) clearTimeout(pending.timer);
        this.pending.clear();
    }

    // Citește titlurile "@" și linia "parents::" de sub fiecare
    store(file, data, cache) {
        const headings = (cache?.headings ?? [])
            .filter(h => HEADING_MARK.test(h.heading));
        const lines = data.split(/\r?\n/);
        const entries = [];
        const snapshot = [];

        for (const h of headings) {
            const line = h.position.start.line;
            let links = [];

            // Prima linie nevidă de sub titlu trebuie să fie "parents::"
            for (let i = line + 1; i < lines.length; i++) {
                const text = lines[i].trim();

                if (!text) continue;

                const match = /^parents::\s*(.*)$/i.exec(text);

                if (match) links = extractLinks(match[1]);

                break;
            }

            entries.push({ line, norm: normalizeHeading(h.heading), links });
            snapshot.push({
                norm: normalizeHeading(h.heading),
                raw: h.heading.trim()
            });
        }

        this.entries.set(file.path, entries);
        this.snapshots.set(file.path, snapshot);
        this.parsed.add(file.path);
    }

    // Citește notițele care nu au fost încă citite
    async loadMissing() {
        if (this.loading) {
            this.reload = true;
            return;
        }

        this.loading = true;

        try {
            do {
                this.reload = false;
                let loaded = false;

                for (const file of this.app.vault.getMarkdownFiles()) {
                    if (this.parsed.has(file.path)) continue;

                    const cache = this.app.metadataCache.getFileCache(file);

                    if (!cache) continue;

                    const hasMarked = (cache.headings ?? [])
                        .some(h => HEADING_MARK.test(h.heading));

                    if (!hasMarked) {
                        this.entries.set(file.path, []);
                        this.snapshots.set(file.path, []);
                        this.parsed.add(file.path);
                        continue;
                    }

                    try {
                        const data = await this.app.vault.cachedRead(file);

                        // Între timp a venit o versiune mai nouă
                        if (this.parsed.has(file.path)) continue;

                        this.store(file, data, cache);
                        loaded = true;
                    } catch (error) {
                        console.error("Knowledge Navigation: read failed", error);
                    }
                }

                if (loaded) this.plugin.requestRefresh();
            } while (this.reload);
        } finally {
            this.loading = false;
        }
    }

    // Notița a fost modificată sau indexată din nou
    onChanged(file, data, cache) {
        if (file.extension !== "md") return;

        const path = file.path;
        const before = this.snapshots.get(path);
        const oldSignature = JSON.stringify(this.entries.get(path) ?? []);

        this.store(file, data, cache);

        if (JSON.stringify(this.entries.get(path)) !== oldSignature) {
            this.plugin.requestRefresh();
        }

        // Fără titlurile de dinainte nu avem cu ce compara
        if (!before) return;

        let pending = this.pending.get(path);

        if (!pending && sameSnapshot(before, this.snapshots.get(path))) return;

        // "base" = titlurile de dinaintea scrisului, păstrate până te oprești
        if (!pending) {
            pending = { base: before, timer: null };
            this.pending.set(path, pending);
        }

        clearTimeout(pending.timer);
        pending.timer = setTimeout(() => this.flush(path), RENAME_DELAY);
    }

    onDelete(file) {
        this.forget(file.path);
        this.plugin.requestRefresh();
    }

    onRename(file, oldPath) {
        this.forget(oldPath);
        this.plugin.requestRefresh();

        // Notița redenumită este citită din nou
        this.loadMissing();
    }

    forget(path) {
        const pending = this.pending.get(path);

        if (pending) clearTimeout(pending.timer);

        this.pending.delete(path);
        this.entries.delete(path);
        this.snapshots.delete(path);
        this.parsed.delete(path);
    }


    /* ---------- Titlu redenumit -> linkuri actualizate ---------- */

    async flush(path) {
        const pending = this.pending.get(path);

        this.pending.delete(path);

        if (!pending) return;

        const file = this.app.vault.getAbstractFileByPath(path);

        if (!(file instanceof TFile)) return;

        const rename = this.detectRename(
            pending.base,
            this.snapshots.get(path) ?? []
        );

        if (!rename) return;

        try {
            await this.rewriteLinks(file, rename.oldNorm, rename.newRaw);
        } catch (error) {
            console.error("Knowledge Navigation: rename failed", error);
        }
    }

    // Redenumire = același număr de titluri și exact unul cu text schimbat
    detectRename(base, now) {
        if (base.length !== now.length) return null;

        let found = null;

        for (let i = 0; i < base.length; i++) {
            if (base[i].norm === now[i].norm) continue;

            // Mai multe schimbări deodată: nu putem ști care e care
            if (found) return null;

            found = { oldNorm: base[i].norm, newRaw: now[i].raw, newNorm: now[i].norm };
        }

        if (!found || !found.oldNorm || !found.newNorm) return null;

        // Două titluri cu același nume în notiță: nu știm la care duceau linkurile
        if (base.filter(item => item.norm === found.oldNorm).length > 1) {
            return null;
        }

        return found;
    }

    async rewriteLinks(target, oldNorm, newRaw) {
        for (const file of this.app.vault.getMarkdownFiles()) {
            const entries = this.entries.get(file.path);

            if (!entries) continue;

            const used = entries.some(entry =>
                entry.links.some(link =>
                    this.pointsTo(link, file.path, target, oldNorm)
                )
            );

            if (!used) continue;

            await this.app.vault.process(file, content =>
                this.rewriteContent(content, file.path, target, oldNorm, newRaw)
            );
        }
    }

    // Linkul arată spre titlul (vechi) din notița "target"?
    pointsTo(inner, sourcePath, target, oldNorm) {
        const { filePart, headingPart } = splitLink(inner);

        if (!headingPart || headingPart.startsWith("^")) return false;
        if (normalizeHeading(headingPart) !== oldNorm) return false;

        const dest = filePart
            ? this.app.metadataCache.getFirstLinkpathDest(filePart, sourcePath)
            : this.app.vault.getAbstractFileByPath(sourcePath);

        return !!dest && dest.path === target.path;
    }

    rewriteContent(content, sourcePath, target, oldNorm, newRaw) {
        return content.split("\n").map(line => {
            if (!/^\s*parents::/i.test(line)) return line;

            return line.replace(/\[\[([^\]]+)\]\]/g, (match, inner) => {
                if (!this.pointsTo(inner, sourcePath, target, oldNorm)) {
                    return match;
                }

                const bar = inner.indexOf("|");
                const alias = bar >= 0 ? inner.slice(bar) : "";
                const main = bar >= 0 ? inner.slice(0, bar) : inner;
                const hash = main.lastIndexOf("#");
                const oldHeading = main.slice(hash + 1);

                // Păstrează stilul: cu @ dacă și linkul vechi avea @
                let heading = HEADING_MARK.test(oldHeading)
                    ? newRaw
                    : newRaw.replace(/^\s*@\s*/, "");

                heading = heading
                    .replace(/[#|^\[\]]/g, " ")
                    .replace(/\s+/g, " ")
                    .trim();

                return `[[${main.slice(0, hash + 1)}${heading}${alias}]]`;
            });
        }).join("\n");
    }
}


class KnowledgeNavigationView extends ItemView {

    constructor(leaf, plugin) {
        super(leaf);

        this.plugin = plugin;
        this.childrenByParent = new Map();   // cale părinte -> notițe copil
        this.parentsByPage = new Map();      // cale pagină -> părinți (notițe)
        this.headingChildren = new Map();    // id părinte -> titluri copil
        this.followNextNote = false;         // true doar când nu e nicio notiță deschisă
        this.commonTree = this.newTree();    // arborele comun
        this.tabTrees = new WeakMap();       // tab -> arbore propriu
        this.shownTree = null;               // arborele afișat acum
        this.currentTab = null;              // tabul cu notița curentă
        this.openTabs = new Set();           // taburile deschise
    }

    getViewType() {
        return VIEW_TYPE_KNOWLEDGE_NAVIGATION;
    }

    getDisplayText() {
        return "Knowledge Navigation";
    }

    getIcon() {
        return "network";
    }

    async onOpen() {
        this.followNextNote = !this.app.workspace.getActiveFile();

        this.renderNavigation();

        // Arborele NU urmează notița selectată. Doar după ce ai închis
        // toate notițele, prima notiță deschisă îl reconstruiește.
        this.registerEvent(
            this.app.workspace.on("file-open", file => {
                if (!this.followNextNote) return;
                if (!file || file.extension !== "md") return;

                this.followNextNote = false;
                this.commonTree.root = null;
                this.renderNavigation();
            })
        );

        this.openTabs = this.getMainTabs();

        // Ai închis un tab (o notiță): arborele revine la normal
        this.registerEvent(
            this.app.workspace.on("layout-change", () => {
                const tabs = this.getMainTabs();
                const closed = [...this.openTabs].some(tab => !tabs.has(tab));
                const empty =
                    !this.app.workspace.getLeavesOfType("markdown").length;

                this.openTabs = tabs;

                if (!closed && !(empty && !this.followNextNote)) return;

                if (empty) {
                    this.followNextNote = true;
                    this.tabTrees = new WeakMap();
                }

                if (!tabs.has(this.currentTab)) this.currentTab = null;

                this.commonTree = this.newTree();
                this.renderNavigation();
            })
        );

        // Alt tab: afișează arborele acelui tab
        this.registerEvent(
            this.app.workspace.on("active-leaf-change", leaf => {
                const { leftSplit, rightSplit } = this.app.workspace;
                const side = [leftSplit, rightSplit];

                // Click în panourile laterale: tabul curent rămâne
                if (!leaf || side.includes(leaf.getRoot())) return;

                this.currentTab = leaf;
                this.showTabTree();
            })
        );

        // Rădăcina redenumită sau mutată rămâne rădăcină
        this.registerEvent(
            this.app.vault.on("rename", (file, oldPath) => {
                const update = tree => {
                    if (tree?.root === oldPath) tree.root = file.path;
                };

                update(this.commonTree);
                this.app.workspace.iterateAllLeaves(
                    leaf => update(this.tabTrees.get(leaf))
                );
                this.renderNavigation();
            })
        );

        const refresh = () => this.renderNavigation();

        this.registerEvent(this.app.metadataCache.on("resolved", refresh));
        this.registerEvent(this.app.vault.on("modify", refresh));
        this.registerEvent(this.app.vault.on("create", refresh));
        this.registerEvent(this.app.vault.on("delete", refresh));
    }

    async onClose() {
    }


    /* ---------- Pagina curentă și rădăcina ---------- */

    getCurrentPage() {
        const file = this.app.workspace.getActiveFile();

        if (!file || file.extension !== "md") return null;

        return { file };
    }

    getMainTabs() {
        const tabs = new Set();

        this.app.workspace.iterateRootLeaves(leaf => {
            tabs.add(leaf);
        });

        return tabs;
    }

    newTree(root = null, openState = new Map()) {
        return { root, openState };
    }

    // Tabul cu notița pe care lucrezi (nu panoul lateral)
    getCurrentTab() {
        return this.currentTab || this.app.workspace.getMostRecentLeaf();
    }

    getTree() {
        return this.tabTrees.get(this.getCurrentTab()) || this.commonTree;
    }

    showTabTree() {
        if (this.getTree() !== this.shownTree) this.renderNavigation();
    }

    // Arborele nou este doar pentru tabul în care ești
    async setAsRoot(file) {
        await this.openWithOwnTree(file, false);
    }

    // Deschide pagina și arată arborele ei (click dreapta, Ctrl+O)
    async openWithOwnTree(file, inNewTab) {
        const tree = this.newTree(file.path);

        if (inNewTab) await this.openInNewTab(file, tree);
        else await this.openInCurrentTab(file, tree);

        const leaf = this.currentTab;
        this.renderNavigation();

        // Obsidian poate muta focusul înapoi după închiderea ferestrei:
        // puțin mai târziu, revenim la tabul deschis și redesenăm
        setTimeout(() => {
            if (!leaf || !this.tabTrees.has(leaf)) return;

            this.app.workspace.setActiveLeaf(leaf, { focus: true });
            this.currentTab = leaf;
            this.renderNavigation();
        }, 150);
    }


    /* ---------- Deschidere notițe ---------- */

    // În tabul pe care lucrezi; arborele rămâne cel dat.
    // eState = { line } deschide notița direct la un titlu.
    async openInCurrentTab(file, tree = this.getTree(), eState) {
        let leaf = this.getCurrentTab();
        const type = leaf?.view.getViewType();

        // Tab fixat (pinned) sau fără notiță: lasă Obsidian să aleagă
        if (
            !leaf || leaf.getViewState().pinned ||
            (type !== "markdown" && type !== "empty")
        ) {
            leaf = this.app.workspace.getLeaf(false);
        }

        await this.openInLeaf(file, leaf, tree, eState);
    }

    // Tab nou cu o copie a arborelui din care vii
    async openInNewTab(file, tree, eState) {
        const current = this.getTree();

        if (!tree) {
            tree = current === this.commonTree
                ? current
                : this.newTree(current.root, new Map(current.openState));
        }

        await this.openInLeaf(
            file, this.app.workspace.getLeaf("tab"), tree, eState
        );
    }

    async openInLeaf(file, leaf, tree, eState) {
        if (!leaf) return;

        this.followNextNote = false;

        if (tree === this.commonTree) this.tabTrees.delete(leaf);
        else this.tabTrees.set(leaf, tree);

        this.currentTab = leaf;
        await leaf.openFile(file, eState ? { eState } : undefined);
        this.showTabTree();
    }


    /* ---------- Ierarhia (proprietatea "parents" + titlurile "@") ---------- */

    // [[Folder/Physics#Titlu|Alias]] -> Folder/Physics
    extractLinkPath(value) {
        if (!value) return "";

        return String(value)
            .trim()
            .replace(/^["']|["']$/g, "")
            .replace(/^\[\[/, "")
            .replace(/\]\]$/, "")
            .split("|")[0]
            .split("#")[0]
            .trim();
    }

    getPages() {
        return this.app.vault
            .getMarkdownFiles()
            .map(file => ({ file }));
    }

    // Titlurile care încep cu "@", în ordinea din notiță
    getSelectedHeadings(file) {
        const headings = this.app.metadataCache.getFileCache(file)?.headings;

        if (!headings) return [];

        return headings
            .filter(h => HEADING_MARK.test(h.heading))
            .map(h => ({
                raw: h.heading.trim(),
                text: h.heading.replace(/^\s*@\s*/, "").trim(),
                level: h.level,
                line: h.position.start.line
            }));
    }

    buildParentIndex(pages) {
        const childrenByParent = new Map();
        const parentsByPage = new Map();
        const pageByPath = new Map();
        const pageByBasename = new Map();

        for (const page of pages) {
            pageByPath.set(page.file.path, page);
            pageByBasename.set(page.file.basename, page);
        }

        const addUnique = (map, key, page) => {
            if (!map.has(key)) map.set(key, []);

            const list = map.get(key);

            if (!list.some(item => item.file.path === page.file.path)) {
                list.push(page);
            }
        };

        for (const page of pages) {
            const property = this.app.metadataCache
                .getFileCache(page.file)?.frontmatter?.parents;

            if (property === undefined || property === null) continue;

            const parents = Array.isArray(property) ? property : [property];

            for (const parent of parents) {
                const parentPath = this.extractLinkPath(parent);

                if (!parentPath) continue;

                const parentFile = this.app.metadataCache
                    .getFirstLinkpathDest(parentPath, page.file.path);

                const parentPage =
                    (parentFile && pageByPath.get(parentFile.path)) ||
                    pageByBasename.get(parentPath);

                // Negăsit sau pagina este propriul părinte
                if (!parentPage || parentPage.file.path === page.file.path) {
                    continue;
                }

                addUnique(childrenByParent, parentPage.file.path, page);
                addUnique(parentsByPage, page.file.path, parentPage);
            }
        }

        for (const children of childrenByParent.values()) {
            children.sort((a, b) =>
                a.file.basename.localeCompare(b.file.basename)
            );
        }

        const headingChildren = this.buildHeadingIndex(
            pages, pageByPath, pageByBasename, parentsByPage
        );

        return { childrenByParent, parentsByPage, headingChildren };
    }

    // Cine sunt copiii fiecărei notițe și fiecărui titlu (id părinte -> titluri)
    buildHeadingIndex(pages, pageByPath, pageByBasename, parentsByPage) {
        const nodesByFile = new Map();   // cale -> titluri
        const parentIds = new Map();     // id titlu -> id-uri părinți

        // 1. Părintele natural: titlul de nivel mai mic de deasupra, altfel notița
        for (const page of pages) {
            const path = page.file.path;
            const nodes = this.getSelectedHeadings(page.file).map((h, i) => ({
                kind: "heading",
                id: `${path}#${i}`,
                file: page.file,
                ...h
            }));
            const stack = [];

            for (const node of nodes) {
                while (
                    stack.length && stack[stack.length - 1].level >= node.level
                ) {
                    stack.pop();
                }

                parentIds.set(node.id, [
                    stack.length ? stack[stack.length - 1].id : path
                ]);
                stack.push(node);
            }

            nodesByFile.set(path, nodes);
        }

        // Este "ancestorId" printre strămoșii lui "startId"? (previne ciclurile)
        const isBelow = (startId, ancestorId) => {
            const seen = new Set();
            const todo = [startId];

            while (todo.length) {
                const id = todo.pop();

                if (id === ancestorId) return true;
                if (seen.has(id)) continue;

                seen.add(id);

                const ups = parentIds.has(id)
                    ? parentIds.get(id)
                    : (parentsByPage.get(id) || []).map(p => p.file.path);

                todo.push(...ups);
            }

            return false;
        };

        // [[NOTE#@titlu]] -> id titlu; [[NOTE]] -> calea notiței
        const resolve = (inner, sourcePath) => {
            const { filePart, headingPart } = splitLink(inner);

            if (headingPart.startsWith("^")) return null;

            let file = null;

            if (!filePart) {
                file = pageByPath.get(sourcePath)?.file;
            } else {
                const dest = this.app.metadataCache
                    .getFirstLinkpathDest(filePart, sourcePath);

                file = (dest && pageByPath.get(dest.path)?.file) ||
                    pageByBasename.get(filePart)?.file || null;
            }

            if (!file) return null;
            if (!headingPart) return file.path;

            const wanted = normalizeHeading(headingPart);
            const node = (nodesByFile.get(file.path) || [])
                .find(n => normalizeHeading(n.raw) === wanted);

            return node ? node.id : null;
        };

        // 2. Linia "parents::" mută titlul sub părinții ei
        for (const page of pages) {
            const path = page.file.path;
            const entries = this.plugin.headingLinks.getEntries(path);

            if (!entries.length) continue;

            for (const node of nodesByFile.get(path) || []) {
                const norm = normalizeHeading(node.raw);
                const entry = entries
                    .find(e => e.line === node.line && e.norm === norm);

                if (!entry) continue;

                const targets = [];

                for (const inner of entry.links) {
                    const id = resolve(inner, path);

                    // Negăsit, duplicat sau ar crea un ciclu
                    if (!id || targets.includes(id) || isBelow(id, node.id)) {
                        continue;
                    }

                    targets.push(id);
                }

                // Niciun link valid: titlul rămâne la locul lui
                if (targets.length) parentIds.set(node.id, targets);
            }
        }

        const headingChildren = new Map();

        for (const nodes of nodesByFile.values()) {
            for (const node of nodes) {
                for (const parentId of parentIds.get(node.id)) {
                    if (!headingChildren.has(parentId)) {
                        headingChildren.set(parentId, []);
                    }

                    headingChildren.get(parentId).push(node);
                }
            }
        }

        for (const list of headingChildren.values()) {
            list.sort((a, b) =>
                a.file.basename.localeCompare(b.file.basename) ||
                a.file.path.localeCompare(b.file.path) ||
                a.line - b.line
            );
        }

        return headingChildren;
    }

    getNodeId(node) {
        return node.kind === "heading" ? node.id : node.file.path;
    }

    // Notițele copil ale unei notițe
    getChildren(page) {
        return this.childrenByParent.get(page.file.path) || [];
    }

    // Tot ce apare sub un rând: întâi titlurile, apoi notițele copil
    getChildNodes(node) {
        const headings = this.headingChildren.get(this.getNodeId(node)) || [];
        const notes = node.kind === "heading" ? [] : this.getChildren(node);

        return [...headings, ...notes];
    }

    // Câte titluri sunt sub rând (la orice nivel)
    countHeadings(node) {
        const list = this.headingChildren.get(this.getNodeId(node)) || [];

        return list.reduce(
            (sum, heading) => sum + 1 + this.countHeadings(heading), 0
        );
    }

    // Notiță: "(1N 3H)"; titlu: "(2H)"
    getCountText(node) {
        const headings = this.countHeadings(node);

        if (node.kind === "heading") return `(${headings}H)`;

        return `(${this.getChildren(node).length}N ${headings}H)`;
    }

    // Primul părinte, folosit pentru navigarea înapoi
    getParentPage(page) {
        return this.parentsByPage.get(page.file.path)?.[0] || null;
    }

    getAncestorPages(page, maxDepth = 2) {
        const ancestors = [];
        const visited = new Set();
        let current = page;

        while (current && ancestors.length < maxDepth) {
            const parent = this.getParentPage(current);

            if (!parent || visited.has(parent.file.path)) break;

            visited.add(parent.file.path);
            ancestors.push(parent);
            current = parent;
        }

        return ancestors;
    }


    /* ---------- Click-uri ---------- */

    // "line" = linia titlului; fără el, se deschide notița de la început
    bindNoteActions(element, file, line) {
        const eState = line === undefined ? undefined : { line };

        // Click stânga: deschide pagina în tabul curent
        element.addEventListener("click", async event => {
            event.preventDefault();
            event.stopPropagation();

            // Ctrl/Cmd + click: tab nou
            if (event.ctrlKey || event.metaKey) {
                await this.openInNewTab(file, undefined, eState);
            } else {
                await this.openInCurrentTab(file, undefined, eState);
            }
        });

        // Oprește derularea automată la apăsarea rotiței
        element.addEventListener("mousedown", event => {
            if (event.button === 1) event.preventDefault();
        });

        // Click pe rotiță: tab nou
        element.addEventListener("auxclick", async event => {
            if (event.button !== 1) return;

            event.preventDefault();
            event.stopPropagation();
            await this.openInNewTab(file, undefined, eState);
        });

        // Click dreapta: schimbă rădăcina (pe un titlu: notița lui)
        element.addEventListener("contextmenu", async event => {
            event.preventDefault();
            event.stopPropagation();
            await this.setAsRoot(file);
        });
    }


    /* ---------- Afișare ---------- */

    createNoteCount(parent, text) {
        const element = parent.createEl("span");

        element.textContent = ` ${text}`;
        element.style.marginLeft = "4px";
        element.style.color = "var(--text-muted)";
        element.style.fontSize = "0.85em";
    }

    renderNavigation() {
        const container = this.containerEl.children[1];

        if (!container) return;

        container.empty();
        container.style.padding = "8px 10px 20px 0px";

        const pages = this.getPages();
        const indexes = this.buildParentIndex(pages);

        this.childrenByParent = indexes.childrenByParent;
        this.parentsByPage = indexes.parentsByPage;
        this.headingChildren = indexes.headingChildren;

        const tree = this.getTree();
        this.shownTree = tree;

        const rootPath = tree.root;
        let currentPage = null;

        if (rootPath && rootPath !== TOP_LEVEL) {
            currentPage =
                pages.find(page => page.file.path === rootPath) || null;
        }

        if (!currentPage && rootPath !== TOP_LEVEL) {
            currentPage = this.getCurrentPage();
        }

        // Fixează ce e afișat, ca re-randările să nu schimbe arborele
        tree.root = currentPage ? currentPage.file.path : TOP_LEVEL;

        if (!currentPage) {
            pages
                .filter(page => !this.parentsByPage.has(page.file.path))
                .forEach(page => this.renderNode(container, page, 0));

            return;
        }

        this.renderBackNavigation(container, currentPage);
        this.renderNode(container, currentPage, 0);
    }

    renderBackNavigation(container, currentPage) {
        const ancestors = this.getAncestorPages(currentPage, 2);

        if (ancestors.length === 0) return;

        const backNav = container.createDiv();
        backNav.style.marginBottom = "5px";

        // Categoria cea mai înaltă apare prima
        [...ancestors].reverse().forEach(ancestor => {
            const row = backNav.createDiv();

            row.style.display = "flex";
            row.style.alignItems = "center";
            row.style.height = "23px";
            row.style.minHeight = "23px";
            row.style.padding = "0";

            const arrow = row.createEl("span");

            arrow.textContent = "◀";
            arrow.style.display = "inline-flex";
            arrow.style.alignItems = "center";
            arrow.style.justifyContent = "center";
            arrow.style.width = "18px";
            arrow.style.minWidth = "18px";
            arrow.style.fontSize = "10px";
            arrow.style.fontWeight = "bold";
            arrow.style.color = "var(--text-muted)";
            arrow.style.cursor = "pointer";

            const link = row.createEl("a");

            link.textContent = ancestor.file.basename;
            link.href = "#";
            link.style.cursor = "pointer";
            link.style.textDecoration = "none";

            this.createNoteCount(row, this.getCountText(ancestor));

            this.bindNoteActions(arrow, ancestor.file);
            this.bindNoteActions(link, ancestor.file);

            const separator = backNav.createDiv();

            separator.style.height = "1px";
            separator.style.backgroundColor =
                "var(--background-modifier-border)";
            separator.style.margin = "0";
        });
    }

    // "node" este o notiță ({ file }) sau un titlu ({ kind: "heading", ... })
    renderNode(container, node, level, path = new Set()) {
        const id = this.getNodeId(node);

        // Previne relațiile circulare
        if (path.has(id)) return;

        const nextPath = new Set(path);
        nextPath.add(id);

        const isHeading = node.kind === "heading";
        const children = this.getChildNodes(node);
        const hasChildren = children.length > 0;

        const key = [...nextPath].join(">");
        const tree = this.shownTree;
        const isOpen = tree.openState.get(key) ?? level < 1;

        const branch = container.createDiv();

        branch.style.position = "relative";
        branch.style.left = level === 0 ? "0px" : "10px";

        const row = branch.createDiv();

        row.style.position = "relative";
        row.style.display = "flex";
        row.style.alignItems = "center";
        row.style.minHeight = "24px";
        row.style.paddingLeft = "0px";

        const content = row.createDiv();

        content.style.display = "flex";
        content.style.alignItems = "center";

        const arrow = content.createEl("span");

        arrow.style.width = "18px";
        arrow.style.minWidth = "18px";
        arrow.style.display = "inline-flex";
        arrow.style.alignItems = "center";
        arrow.style.justifyContent = "center";
        arrow.style.fontSize = "12px";

        if (hasChildren) {
            arrow.textContent = isOpen ? "▼" : "▶";
            arrow.style.cursor = "pointer";
            arrow.style.color = "var(--text-normal)";
        } else {
            arrow.textContent = "▶";
            arrow.style.opacity = "0.25";
            arrow.style.cursor = "default";
        }

        const link = content.createEl("a");
        const href = isHeading
            ? `${node.file.path}#${node.raw}`
            : node.file.path;

        link.className = "internal-link";
        link.textContent = isHeading
            ? (node.text || node.raw)
            : node.file.basename;
        link.dataset.href = href;
        link.href = href;
        link.style.cursor = "pointer";

        this.createNoteCount(content, this.getCountText(node));
        this.bindNoteActions(link, node.file, isHeading ? node.line : undefined);

        if (!hasChildren) return;

        const childContainer = branch.createDiv();

        childContainer.style.position = "relative";
        childContainer.style.display = isOpen ? "block" : "none";
        childContainer.style.marginLeft = "4.2px";

        // Linia verticală a ierarhiei
        const line = childContainer.createDiv();

        line.style.position = "absolute";
        line.style.left = "5px";
        line.style.top = "0";
        line.style.bottom = "0";
        line.style.width = "2px";
        line.style.backgroundColor = "var(--background-modifier-border)";

        const childrenContainer = childContainer.createDiv();

        for (const child of children) {
            this.renderNode(childrenContainer, child, level + 1, nextPath);
        }

        arrow.addEventListener("click", event => {
            event.stopPropagation();

            const expanded = childContainer.style.display !== "none";

            tree.openState.set(key, !expanded);
            childContainer.style.display = expanded ? "none" : "block";
            arrow.textContent = expanded ? "▶" : "▼";
        });
    }
}


// Fereastra de căutare a pluginului (se pune pe Ctrl+O)
class PageSearchModal extends FuzzySuggestModal {

    constructor(plugin) {
        super(plugin.app);

        this.plugin = plugin;
        this.files = new WeakMap();          // rând din listă -> notiță
        this.setPlaceholder("Search page...");

        // Textul de ajutor din partea de jos a ferestrei
        this.setInstructions([
            { command: "Left click (Enter)", purpose: "open in current tab, keep tree" },
            { command: "Right click (Shift+Enter)", purpose: "open in current tab, change tree" },
            { command: "Middle click (Ctrl+Enter)", purpose: "open in new tab, change tree" }
        ]);

        // Unul sub altul, cu spațiu mic între rânduri
        const help = this.modalEl.querySelector(".prompt-instructions");

        if (help) {
            help.style.flexDirection = "column";
            help.style.alignItems = "flex-start";
            help.style.gap = "0";
            help.style.lineHeight = "1.2";
        }

        // Rotiță și click dreapta, prinse înaintea oricui (window, capture)
        this.onMouse = event => {
            const type = event.type;
            const special = type === "contextmenu" ||
                event.button === 1 || event.button === 2;

            if (!special) return;

            const row = event.target.closest?.(".suggestion-item");
            const file = row && this.files.get(row);

            if (!file) return;

            event.preventDefault();
            event.stopImmediatePropagation();

            if (
                type === "contextmenu" ||
                (type === "mouseup" && event.button === 2)
            ) {
                this.pick(file, false);          // dreapta
            } else if (type === "auxclick" && event.button === 1) {
                this.pick(file, true);           // rotiță
            }
        };

        // Rezervă din tastatură: Shift+Enter = ca un click dreapta
        this.scope.register(["Shift"], "Enter", event => {
            this.chooser.useSelectedItem(event);
            return false;
        });

        // Ctrl/Cmd+Enter: tab nou, cu arborele paginii alese
        this.scope.register(["Mod"], "Enter", event => {
            this.chooser.useSelectedItem(event);
            return false;
        });
    }

    onOpen() {
        super.onOpen();
        this.picked = false;

        for (const type of ["mousedown", "mouseup", "auxclick", "contextmenu"]) {
            window.addEventListener(type, this.onMouse, true);
        }
    }

    onClose() {
        // Puțin mai târziu, ca să prindă și restul aceluiași click
        setTimeout(() => {
            for (const type of ["mousedown", "mouseup", "auxclick", "contextmenu"]) {
                window.removeEventListener(type, this.onMouse, true);
            }
        }, 0);

        super.onClose();
    }

    // Prima apare ultima pagină accesată, apoi celelalte deschise recent
    getItems() {
        const recent = this.app.workspace.getLastOpenFiles();
        const current = this.app.workspace.getActiveFile()?.path;
        const rank = file => {
            if (file.path === current) return -1;

            const index = recent.indexOf(file.path);
            return index === -1 ? recent.length : index;
        };

        return this.app.vault
            .getMarkdownFiles()
            .sort((a, b) => rank(a) - rank(b));
    }

    // Se caută după cale/nume și după aliases
    getItemText(file) {
        const aliases = this.app.metadataCache
            .getFileCache(file)?.frontmatter?.aliases;

        return [file.path.replace(/\.md$/, ""), ...[aliases ?? []].flat()]
            .join(" ");
    }

    renderSuggestion(match, element) {
        const file = match.item;

        this.files.set(element, file);
        element.createDiv({ text: file.path.replace(/\.md$/, "") });
    }

    // Mai întâi se închide fereastra, apoi se deschide pagina (o singură dată)
    pick(file, inNewTab, changeTree = true) {
        if (this.picked) return;

        this.picked = true;

        setTimeout(() => {
            this.close();
            this.plugin.openFromSearch(file, inNewTab, changeTree);
        }, 0);
    }

    // Obsidian ajunge aici la Enter și click stânga (uneori și la dreapta)
    selectSuggestion(match, event) {
        const right = event.type === "contextmenu" ||
            event.button === 2 || event.shiftKey;
        const inNewTab =
            event.button === 1 || event.ctrlKey || event.metaKey;

        this.pick(match.item, !!inNewTab && !right, !!(right || inNewTab));
    }

    onChooseItem() {}
}


module.exports = class KnowledgeNavigationPlugin extends Plugin {

    async onload() {
        this.headingLinks = new HeadingLinks(this);
        this.refreshTimer = null;

        this.registerView(
            VIEW_TYPE_KNOWLEDGE_NAVIGATION,
            leaf => new KnowledgeNavigationView(leaf, this)
        );

        this.addRibbonIcon(
            "network",
            "Open Knowledge Navigation",
            () => this.activateView()
        );

        this.addCommand({
            id: "open-knowledge-navigation",
            name: "Open Knowledge Navigation",
            callback: () => this.activateView()
        });

        this.addCommand({
            id: "search-page",
            name: "Search page",
            callback: () => new PageSearchModal(this).open()
        });

        // Liniile "parents::" de sub titluri și redenumirile
        this.registerEvent(
            this.app.metadataCache.on("changed", (file, data, cache) =>
                this.headingLinks.onChanged(file, data, cache)
            )
        );
        this.registerEvent(
            this.app.metadataCache.on("resolved", () =>
                this.headingLinks.loadMissing()
            )
        );
        this.registerEvent(
            this.app.vault.on("delete", file =>
                this.headingLinks.onDelete(file)
            )
        );
        this.registerEvent(
            this.app.vault.on("rename", (file, oldPath) =>
                this.headingLinks.onRename(file, oldPath)
            )
        );

        this.app.workspace.onLayoutReady(() => this.headingLinks.loadMissing());
    }

    onunload() {
        this.headingLinks.dispose();
        clearTimeout(this.refreshTimer);
    }

    // Redesenează arborele (grupează mai multe cereri apropiate)
    requestRefresh() {
        clearTimeout(this.refreshTimer);

        this.refreshTimer = setTimeout(() => {
            this.app.workspace
                .getLeavesOfType(VIEW_TYPE_KNOWLEDGE_NAVIGATION)
                .forEach(leaf => leaf.view?.renderNavigation?.());
        }, 100);
    }

    async openFromSearch(file, inNewTab, changeTree) {
        const view = this.app.workspace
            .getLeavesOfType(VIEW_TYPE_KNOWLEDGE_NAVIGATION)[0]?.view;

        if (view instanceof KnowledgeNavigationView) {
            // Fără nicio notiță deschisă, arborele se face pentru pagină
            if (changeTree || view.followNextNote) {
                await view.openWithOwnTree(file, inNewTab);
            } else {
                await view.openInCurrentTab(file);
            }
            return;
        }

        // Arborele nu este deschis: doar deschide pagina
        await this.app.workspace
            .getLeaf(inNewTab ? "tab" : false)
            .openFile(file);
    }

    async activateView() {
        const existing = this.app.workspace
            .getLeavesOfType(VIEW_TYPE_KNOWLEDGE_NAVIGATION);

        if (existing.length > 0) {
            this.app.workspace.revealLeaf(existing[0]);
            existing[0].view?.renderNavigation?.();
            return;
        }

        const leaf = this.app.workspace.getRightLeaf(false);

        if (!leaf) return;

        await leaf.setViewState({
            type: VIEW_TYPE_KNOWLEDGE_NAVIGATION,
            active: true
        });

        this.app.workspace.revealLeaf(leaf);
    }
};
