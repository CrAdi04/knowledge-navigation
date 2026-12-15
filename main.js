const { Plugin, ItemView, FuzzySuggestModal } = require("obsidian");

const VIEW_TYPE_KNOWLEDGE_NAVIGATION = "knowledge-navigation-view";

// Valoare specială: este afișată lista notițelor de nivel superior
const TOP_LEVEL = "*";


class KnowledgeNavigationView extends ItemView {

    constructor(leaf) {
        super(leaf);

        this.childrenByParent = new Map();   // cale părinte -> copii
        this.parentsByPage = new Map();      // cale pagină -> părinți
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

    // În tabul pe care lucrezi; arborele rămâne cel dat
    async openInCurrentTab(file, tree = this.getTree()) {
        let leaf = this.getCurrentTab();
        const type = leaf?.view.getViewType();

        // Tab fixat (pinned) sau fără notiță: lasă Obsidian să aleagă
        if (
            !leaf || leaf.getViewState().pinned ||
            (type !== "markdown" && type !== "empty")
        ) {
            leaf = this.app.workspace.getLeaf(false);
        }

        await this.openInLeaf(file, leaf, tree);
    }

    // Tab nou cu o copie a arborelui din care vii
    async openInNewTab(file, tree) {
        const current = this.getTree();

        if (!tree) {
            tree = current === this.commonTree
                ? current
                : this.newTree(current.root, new Map(current.openState));
        }

        await this.openInLeaf(file, this.app.workspace.getLeaf("tab"), tree);
    }

    async openInLeaf(file, leaf, tree) {
        if (!leaf) return;

        this.followNextNote = false;

        if (tree === this.commonTree) this.tabTrees.delete(leaf);
        else this.tabTrees.set(leaf, tree);

        this.currentTab = leaf;
        await leaf.openFile(file);
        this.showTabTree();
    }


    /* ---------- Ierarhia (doar din proprietatea "parents") ---------- */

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

        return { childrenByParent, parentsByPage };
    }

    getChildren(page) {
        return this.childrenByParent.get(page.file.path) || [];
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

    bindNoteActions(element, file) {
        // Click stânga: deschide pagina în tabul curent
        element.addEventListener("click", async event => {
            event.preventDefault();
            event.stopPropagation();

            // Ctrl/Cmd + click: tab nou
            if (event.ctrlKey || event.metaKey) {
                await this.openInNewTab(file);
            } else {
                await this.openInCurrentTab(file);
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
            await this.openInNewTab(file);
        });

        // Click dreapta: schimbă rădăcina
        element.addEventListener("contextmenu", async event => {
            event.preventDefault();
            event.stopPropagation();
            await this.setAsRoot(file);
        });
    }


    /* ---------- Afișare ---------- */

    createNoteCount(parent, count) {
        const element = parent.createEl("span");

        element.textContent = ` (${count}N)`;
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

            this.createNoteCount(row, this.getChildren(ancestor).length);

            this.bindNoteActions(arrow, ancestor.file);
            this.bindNoteActions(link, ancestor.file);

            const separator = backNav.createDiv();

            separator.style.height = "1px";
            separator.style.backgroundColor =
                "var(--background-modifier-border)";
            separator.style.margin = "0";
        });
    }

    renderNode(container, page, level, path = new Set()) {
        // Previne relațiile circulare
        if (path.has(page.file.path)) return;

        const nextPath = new Set(path);
        nextPath.add(page.file.path);

        const children = this.getChildren(page);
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

        link.className = "internal-link";
        link.textContent = page.file.basename;
        link.dataset.href = page.file.path;
        link.href = page.file.path;
        link.style.cursor = "pointer";

        this.createNoteCount(content, children.length);
        this.bindNoteActions(link, page.file);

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
        this.registerView(
            VIEW_TYPE_KNOWLEDGE_NAVIGATION,
            leaf => new KnowledgeNavigationView(leaf)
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
