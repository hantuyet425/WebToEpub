"use strict";

parserFactory.register("twkan.com", () => new TwkanParser());

class TwkanParser extends Parser {
    constructor() {
        super();
        // Add delay between requests to avoid rate limiting
        this.minimumThrottle = 2000;
        this.resumableChapterCollection = true;
    }

    getRateLimit() {
        return Math.max(super.getRateLimit(), HttpClient.twkanAdaptiveDelay);
    }

    // A per-URL local checkpoint holds only the chapter title and content DOM.
    // Reopening the same book and selecting the same range resumes automatically.
    static checkpointKey(url) {
        return "twkan-chapter-v1:" + new URL(url).href;
    }

    static checkpointStorage() {
        return util.isFirefox() ? browser.storage.local : chrome.storage.local;
    }

    hasUsableChapter(dom, content = this.findContent(dom)) {
        if (!content) {
            return false;
        }
        let copy = content.cloneNode(true);
        this.removeUnwantedElementsFromContentElement(copy);
        copy.querySelectorAll("h1,h2,h3,h4,h5,h6").forEach(node => node.remove());
        let body = copy.textContent.trim().replace(/\s+/g, "");
        let title = this.findChapterTitle(dom)?.textContent?.trim().replace(/\s+/g, "") || "";
        return body.length > 0 && body !== title;
    }

    async fetchChapter(url) {
        let key = TwkanParser.checkpointKey(url);
        let storage = TwkanParser.checkpointStorage();
        try {
            let entry = (await storage.get(key))[key];
            if (entry && Date.now() - entry.savedAt < 7 * 24 * 60 * 60 * 1000) {
                let cached = new DOMParser().parseFromString(entry.html, "text/html");
                util.setBaseTag(entry.baseUrl, cached);
                if (this.hasUsableChapter(cached)) {
                    return cached;
                }
            }
            if (entry) {
                await storage.remove(key);
            }
        } catch (error) {
            console.warn("Unable to read TWKAN checkpoint", error);
        }

        let dom = await super.fetchChapter(url);
        if (!dom || !this.hasUsableChapter(dom)) {
            throw new Error("TWKAN chapter is empty or title-only: " + url);
        }
        try {
            let snapshot = document.implementation.createHTMLDocument(dom.title);
            util.setBaseTag(dom.baseURI, snapshot);
            let content = this.findContent(dom);
            let title = this.findChapterTitle(dom);
            if (title && !content.contains(title)) {
                snapshot.body.appendChild(snapshot.importNode(title, true));
            }
            let copy = snapshot.importNode(content, true);
            copy.querySelectorAll("script, iframe, object, embed").forEach(node => node.remove());
            snapshot.body.appendChild(copy);
            await storage.set({[key]: {html: snapshot.documentElement.outerHTML,
                baseUrl: dom.baseURI, savedAt: Date.now()}});
        } catch (error) {
            console.warn("Unable to save TWKAN checkpoint", error);
        }
        return dom;
    }

    async clearChapterCheckpoints(urls) {
        try {
            await TwkanParser.checkpointStorage().remove(urls.map(TwkanParser.checkpointKey));
        } catch (error) {
            console.warn("Unable to clear completed TWKAN checkpoints", error);
        }
    }

    convertRawDomToContent(webPage) {
        let content = super.convertRawDomToContent(webPage);
        if (!this.hasUsableChapter(webPage.rawDom, content)) {
            throw new Error("TWKAN chapter has no body after cleanup: " + webPage.sourceUrl);
        }
        return content;
    }

    async getChapterUrls(dom) {
        // Extract book ID from the current URL
        let bookId = this.extractBookId(dom.baseURI);
        if (!bookId) {
            // Fallback: try to get from meta tag
            let metaBookId = dom.querySelector("meta[property='og:book_id']");
            if (metaBookId) {
                bookId = metaBookId.getAttribute("content");
            }
        }
        
        if (!bookId) {
            throw new Error("Could not extract book ID from URL");
        }

        // Fetch the FULL chapter list directly from the AJAX endpoint
        // This bypasses the "Load More" button entirely
        let ajaxUrl = `https://twkan.com/ajax_novels/chapterlist/${bookId}.html`;
        let response = await HttpClient.wrapFetch(ajaxUrl);
        let chapterListDom = response.responseXML;
        
        // The AJAX response contains <ul><li><a href="...">Chapter Title</a></li>...</ul>
        // Get all chapter links from the response
        let links = [...chapterListDom.querySelectorAll("ul li a")]
            .filter(a => a.href.includes("/txt/"));
        
        return links.map(a => util.hyperLinkToChapter(a));
    }

    findContent(dom) {
        // User provided: #txtcontent0
        return dom.querySelector("#txtcontent0");
    }

    customRawDomToContentStep(webPage, content) { // eslint-disable-line no-unused-vars
        // TWKAN separates paragraphs with BR elements, leaving the chapter text
        // directly inside the content DIV.  Wrap each line in a paragraph so the
        // generated XHTML has block-level markup around all readable text.
        let paragraph = null;
        let blockElements = "address, article, aside, blockquote, details, dialog, " +
            "div, dl, fieldset, figcaption, figure, footer, form, h1, h2, h3, h4, " +
            "h5, h6, header, hgroup, hr, main, menu, nav, ol, p, pre, section, " +
            "table, ul";

        for (let node of [...content.childNodes]) {
            if (node.nodeName === "BR") {
                paragraph = null;
                node.remove();
            } else if ((node.nodeType === Node.TEXT_NODE) &&
                (node.textContent.trim().length === 0) && (paragraph === null)) {
                node.remove();
            } else if ((node.nodeType === Node.ELEMENT_NODE) &&
                node.matches(blockElements)) {
                paragraph = null;
            } else {
                if (paragraph === null) {
                    paragraph = content.ownerDocument.createElement("p");
                    content.insertBefore(paragraph, node);
                }
                paragraph.appendChild(node);
            }
        }
    }

    extractTitleImpl(dom) {
        // From main book page: .booknav2 h1 a or h1 a
        let titleEl = dom.querySelector(".booknav2 h1 a, .booknav2 h1, h1 a");
        if (titleEl) {
            return titleEl.textContent.trim();
        }
        // Fallback: try meta tag
        let metaTitle = dom.querySelector("meta[property='og:title']");
        if (metaTitle) {
            return metaTitle.getAttribute("content");
        }
        return dom.querySelector("h1");
    }

    extractAuthor(dom) {
        // From main book page: .booknav2 p contains "作者：" followed by author link
        let authorEl = dom.querySelector(".booknav2 p a[href*='/author/']");
        if (authorEl) {
            return authorEl.textContent.trim();
        }
        // Fallback: try meta tag
        let metaAuthor = dom.querySelector("meta[property='og:novel:author']");
        if (metaAuthor) {
            return metaAuthor.getAttribute("content");
        }
        return super.extractAuthor(dom);
    }

    extractLanguage() {
        return "zh";
    }

    extractSubject(dom) {
        // Get category/genre from meta tag or page
        let metaCategory = dom.querySelector("meta[property='og:novel:category']");
        if (metaCategory) {
            return metaCategory.getAttribute("content");
        }
        let categoryEl = dom.querySelector(".booknav2 p a[href*='/class/']");
        return categoryEl?.textContent?.trim() ?? "";
    }

    extractDescription(dom) {
        // Get description from meta tag or page
        let metaDesc = dom.querySelector("meta[property='og:description']");
        if (metaDesc) {
            return metaDesc.getAttribute("content");
        }
        let descEl = dom.querySelector(".navtxt p");
        return descEl?.textContent?.trim() ?? "";
    }

    findChapterTitle(dom) {
        // User provided: #container > div.mybox > div.txtnav > h1
        // Also try simpler selectors
        return dom.querySelector(".txtnav h1, #container .txtnav h1, h1");
    }

    findCoverImageUrl(dom) {
        // First try the og:image meta tag (most reliable)
        let metaImage = dom.querySelector("meta[property='og:image']");
        if (metaImage) {
            return metaImage.getAttribute("content");
        }
        
        // Try to find cover image in page
        let coverImg = dom.querySelector(".bookimg2 img, .bookimg img");
        if (coverImg) {
            return coverImg.src;
        }
        
        // Fallback: construct URL from book ID
        // Pattern: https://twkan.com/files/article/image/76/76222/76222s.jpg
        let bookId = this.extractBookId(dom.baseURI);
        if (bookId) {
            let prefix = bookId.substring(0, 2);
            return `https://twkan.com/files/article/image/${prefix}/${bookId}/${bookId}s.jpg`;
        }
        
        return null;
    }

    extractBookId(url) {
        // Extract book ID from URL like:
        // https://twkan.com/book/76222.html
        // https://twkan.com/book/76222/index.html
        // https://twkan.com/txt/76222/46362641
        let match = url.match(/\/(?:book|txt)\/(\d+)/);
        return match ? match[1] : null;
    }

    removeUnwantedElementsFromContentElement(element) {
        // Remove common unwanted elements
        util.removeChildElementsMatchingSelector(element, 
            "script, .ads, .ad, .advertisement, #ad, .social-share, .share-buttons, " +
            ".txtcenter, .adsbygoogle, ins.adsbygoogle"
        );
        super.removeUnwantedElementsFromContentElement(element);
    }

    // Note: getInformationEpubItemChildNodes intentionally not defined
    // to skip info page (DOMPurify not available in this extension build)
}
