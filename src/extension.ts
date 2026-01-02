import * as vscode from 'vscode';

/* TODO
- store word regexp (used in two places) in settings
- optimize two binary searches into one, in findSplitIndex and findFollowers
*/

/* ================= CONFIG ================= */

const SCAN_CHUNK_TIME = 10; // Milliseconds of processing per idle tick

/* ================= TYPES ================= */

interface Token {
    word: string;
    offset: number;
}

interface ProcessedCache {
    tokens: Token[];
    wordToIndices: Map<string, number[]>;
    tokenOffsets: number[]; // avoid .map() during search
    cursorOffset: number;
}

class DocumentState {
    // The "ready" cache currently used for completions
    public activeCache?: ProcessedCache;
    
    // Snapshot logic
    public pendingSnapshot?: { text: string; startOffset: number; cursorOffset: number };
    public isIndexing = false;
    private idleTimer?: ReturnType<typeof setTimeout>;

    constructor(public doc: vscode.TextDocument) {}

    public scheduleUpdate(cursorOffset: number) {
        const config = vscode.workspace.getConfiguration('hippieExpand');
        const windowSize = config.get<number>('windowSize') || 200000; //

        // Take a fresh snapshot of the fixed window
        const start = Math.max(0, cursorOffset - windowSize);

        // Get doc length without a full text dump to avoid lag
        const lastLine = this.doc.lineAt(this.doc.lineCount - 1);
        const docLength = this.doc.offsetAt(lastLine.range.end);
        const end = Math.min(docLength, cursorOffset + windowSize);

        // small optimization: don't bother if our snapshot is moved by 5 chars or less, i.e. don't do the expensive getText until we're likely typed at least one whole word
        if (!this.pendingSnapshot || Math.abs(this.pendingSnapshot.cursorOffset - cursorOffset) > 5) 
            // replace the pending (but not yet being indexed) snapshot (while some previous snapshot is being indexed)
            this.pendingSnapshot = {
                text: this.doc.getText(new vscode.Range(this.doc.positionAt(start), this.doc.positionAt(end))),
                startOffset: start,
                cursorOffset: cursorOffset
            };

        if (!this.isIndexing) {
            this.processNextSnapshot();
        }
    }

    private async processNextSnapshot() {
        if (!this.pendingSnapshot) return;

        this.isIndexing = true;
        const snapshot = this.pendingSnapshot;
        this.pendingSnapshot = undefined; // stored the latest, working on it, pendingSnapshot is free to accept new snapshots

        const tokens: Token[] = [];
        const wordToIndices = new Map<string, number[]>();
        const re = /[\p{L}\p{N}'-]+/gu;
        
        // Chunked processing to keep UI responsive
        let match;
        let lastYield = Date.now();

        while ((match = re.exec(snapshot.text))) {
            const word = match[0];
            const wordLc = word.toLowerCase();
            const tokenIdx = tokens.length;
            tokens.push({ word, offset: snapshot.startOffset + match.index });

            if (!wordToIndices.has(wordLc)) wordToIndices.set(wordLc, []);
            wordToIndices.get(wordLc)!.push(tokenIdx);

            // Yield to event loop if chunk takes too long
            if (Date.now() - lastYield > SCAN_CHUNK_TIME) {
                await new Promise(resolve => setTimeout(resolve, 0));
                lastYield = Date.now();
            }
        }

        const tokenOffsets = tokens.map(t => t.offset); // Do this once per indexing
        // ATOMIC SWAP: New cache is ready
        this.activeCache = { 
            tokens, 
            wordToIndices, 
            tokenOffsets,
            cursorOffset: snapshot.cursorOffset 
        };        

        this.isIndexing = false;

        // If a new snapshot arrived while we were indexing, start again
        if (this.pendingSnapshot) {
            this.processNextSnapshot();
        }
    }
}

const states = new WeakMap<vscode.TextDocument, DocumentState>();

/* ================= ACTIVATE ================= */

export function activate(ctx: vscode.ExtensionContext) {
    let providerRegistration: vscode.Disposable | undefined;
    let currentSelector: vscode.DocumentSelector = [];

    const registerProvider = () => {
        const config = vscode.workspace.getConfiguration('hippieExpand');
        const languages = config.get<string[]>('languages') || ['*'];
        
        // deduplicate language list to prevent double-suggestions
        const uniqueLanguages = [...new Set(languages)];
        currentSelector = uniqueLanguages.map(lang => ({ language: lang }));

        if (providerRegistration) {
            providerRegistration.dispose();
        }

        providerRegistration = vscode.languages.registerCompletionItemProvider(
            currentSelector,
            { provideCompletionItems },
            ' ', '-', '\'', ...'0123456789' 
        );
    };

    const trigger = (editor?: vscode.TextEditor, shouldFlash: boolean = false) => {
        if (!editor || !editor.document) return;
        const doc = editor.document;

        if (vscode.languages.match(currentSelector, doc) === 0) return;

        let state = states.get(doc);
        if (!state) {
            state = new DocumentState(doc);
            states.set(doc, state);
            if (shouldFlash) {
                vscode.window.setStatusBarMessage('☮ Hippie Expand Active', 3000);
            }
        }
        state.scheduleUpdate(doc.offsetAt(editor.selection.active));
    };

    registerProvider();
    if (vscode.window.activeTextEditor) {
        trigger(vscode.window.activeTextEditor, true);
    }

    ctx.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration('hippieExpand.languages')) {
                registerProvider();
            }
        }),

        vscode.window.onDidChangeActiveTextEditor(e => trigger(e, true)),

        // use document change listener: rescan if move to area AND start typing
        vscode.workspace.onDidChangeTextDocument(e => {
            const editor = vscode.window.activeTextEditor;
            if (editor && editor.document === e.document) {
                trigger(editor, false);
            }
        }),
        
        { dispose: () => providerRegistration?.dispose() }
    );
}

/* ================= PROVIDER ================= */

function provideCompletionItems(document: vscode.TextDocument, position: vscode.Position): vscode.ProviderResult<vscode.CompletionList> {

    const state = states.get(document);
    const cache = state?.activeCache;

    // If we have no cache, return null so VS Code immediately asks the next provider
    if (!cache) return null;

    const config = vscode.workspace.getConfiguration('hippieExpand');
    const maxCompletions = config.get<number>('maxCompletions') || 10; 

    const cursorOffset = document.offsetAt(position);

    // Use a small range for context to keep getText fast
    const contextRange = new vscode.Range(
        document.positionAt(Math.max(0, cursorOffset - 200)), 
        position
    );
    const textBefore = document.getText(contextRange);

    const isSpace = textBefore.length > 0 && textBefore[textBefore.length - 1] === ' ';

    // Identify exactly where the word-to-match starts in the document
    const words = textBefore.match(/[\p{L}\p{N}'-]+/gu) || [];
    if (words.length === 0) return null;

    let suggestions: string[] = [];
    let wordRange: vscode.Range | undefined;
    let currentPrefix = "";

    if (isSpace) {
        const anchor = words[words.length - 1];
        // The anchor word ends exactly at cursorOffset - 1 (because of the space)
        const anchorStartOffset = cursorOffset - 1 - anchor.length;
        
        suggestions = findFollowers(anchor, anchorStartOffset, cursorOffset, cache, maxCompletions);
    } else {
        currentPrefix = words.pop()!;
        const prefixStartOffset = cursorOffset - currentPrefix.length;

        // Define the exact range of the word being replaced
        wordRange = new vscode.Range(document.positionAt(prefixStartOffset), position);

        const prevWord = words.pop();

        if (prevWord) {
            // Bigram anchor starts before the prefix
            const prevWordStartOffset = prefixStartOffset - 1 - prevWord.length; 
            const bigrams = findFollowers(prevWord, prevWordStartOffset, cursorOffset, cache, maxCompletions)
                .filter(w => w.toLowerCase().startsWith(currentPrefix.toLowerCase()));
            suggestions.push(...bigrams);
        }
        
        suggestions.push(...findPrefixMatches(currentPrefix, prefixStartOffset, cursorOffset, cache, maxCompletions));
    }

    // need to dedupe again because bigram and unigram searches may have returned same words
    const seen = new Set<string>();
    const items: vscode.CompletionItem[] = []; // build the return list
    const lowerPrefix = currentPrefix.toLowerCase();

    for (const word of suggestions) {
        // Filter out suggestions identical to what we are typing (single letters, etc.)
        if (!isSpace && word.toLowerCase() === lowerPrefix) continue;

        if (!seen.has(word)) {
            seen.add(word);
            
            // use 'FILE' for a custom icon
            const item = new vscode.CompletionItem(word, vscode.CompletionItemKind.File);
            item.detail = "(Hippie)";
            item.sortText = items.length.toString().padStart(5, '0');
            
            // Crucial: define the range so it matches the dictionary provider's range
            if (wordRange) item.range = wordRange;

            items.push(item);
        }
        if (items.length >= maxCompletions) break;
    }

    // if items are empty, return null to let other providers take over
    if (items.length === 0) {
        return undefined;
    }

    return new vscode.CompletionList(items, true); // mark as complete
}

/* ================= SEARCH ================= */

/**
 * Helper: Find the insertion index in a sorted array of offsets.
 */
function findSplitIndex(offsets: number[], target: number): number {
    let low = 0;
    let high = offsets.length;
    while (low < high) {
        const mid = (low + high) >>> 1;
        if (offsets[mid] < target) low = mid + 1;
        else high = mid;
    }
    return low;
}

function findFollowers(anchor: string, anchorOffset: number, cursor: number, cache: ProcessedCache, max: number): string[] {
    // Get the list of GLOBAL indices where the anchor word appears
    const indices = cache.wordToIndices.get(anchor.toLowerCase());
    if (!indices || indices.length === 0) return [];

    const result: string[] = [];
    const seenWords = new Set<string>();
    
    // Binary search directly into the existing indices array
    let low = 0;
    let high = indices.length;
    while (low < high) {
        const mid = (low + high) >>> 1;
        // Compare against the offset stored in our global token list
        if (cache.tokens[indices[mid]].offset < anchorOffset) low = mid + 1;
        else high = mid;
    }
    const split = low;

    // BACKWARD CRAWL (Check instances of the anchor appearing BEFORE the cursor)
    for (let i = split - 1; i >= 0; i--) {
        const globalTokenIdx = indices[i]; // The ACTUAL position in cache.tokens
        
        // Skip the specific instance the user is currently typing
        if (cache.tokens[globalTokenIdx].offset === anchorOffset) continue;

        // Check the word that follows this specific instance
        if (globalTokenIdx + 1 < cache.tokens.length) {
            const next = cache.tokens[globalTokenIdx + 1];
            // Only suggest if the follower is physically adjacent (within 20 chars)
            if (next.offset - (cache.tokens[globalTokenIdx].offset + anchor.length) < 20) {
                if (!seenWords.has(next.word)) {
                    seenWords.add(next.word);
                    result.push(next.word);
                }
            }
        }
        if (result.length >= max) return result;
    }

    // FORWARD CRAWL (Check instances of the anchor appearing AFTER the cursor)
    for (let i = split; i < indices.length; i++) {
        const globalTokenIdx = indices[i];
        if (cache.tokens[globalTokenIdx].offset === anchorOffset) continue;

        if (globalTokenIdx + 1 < cache.tokens.length) {
            const next = cache.tokens[globalTokenIdx + 1];
            if (next.offset - (cache.tokens[globalTokenIdx].offset + anchor.length) < 20) {
                if (!seenWords.has(next.word)) {
                    seenWords.add(next.word);
                    result.push(next.word);
                }
            }
        }
        if (result.length >= max) return result;
    }

    return result;
}

function findPrefixMatches(prefix: string, prefixOffset: number, cursor: number, cache: ProcessedCache, max: number): string[] {
    const lowerPrefix = prefix.toLowerCase();
    const result: string[] = [];
    const seenWords = new Set<string>();

    // Use the PRE-CALCULATED offsets array (O(1) access instead of O(N) allocation)
    const split = findSplitIndex(cache.tokenOffsets, cursor);
    
    // BACKWARD CRAWL (Prioritize matches above the cursor)
    for (let i = split - 1; i >= 0; i--) {
        const token = cache.tokens[i];
        if (token.offset === prefixOffset) continue;

        const lc = token.word.toLowerCase()
        if (lc.startsWith(lowerPrefix) && lc !== lowerPrefix) {
            if (!seenWords.has(token.word)) {
                seenWords.add(token.word);
                result.push(token.word);
            }
        }
        if (result.length >= max) return result;
    }

    // FORWARD CRAWL (Matches below the cursor)
    for (let i = split; i < cache.tokens.length; i++) {
        const token = cache.tokens[i];
        if (token.offset === prefixOffset) continue;

        const lc = token.word.toLowerCase()
        if (lc.startsWith(lowerPrefix) && lc !== lowerPrefix) {
            if (!seenWords.has(token.word)) {
                seenWords.add(token.word);
                result.push(token.word);
            }
        }
        if (result.length >= max) return result;
    }

    return result;
}