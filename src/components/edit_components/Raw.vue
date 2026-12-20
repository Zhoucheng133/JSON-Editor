<template>
  <div class="flex h-full min-h-0 flex-col bg-white dark:bg-slate-950">
    <div ref="editorEl" class="raw-editor min-h-0 flex-1 overflow-hidden"></div>

    <!-- 状态栏 -->
    <div
      class="flex shrink-0 items-center gap-2 border-t border-slate-200 px-3 py-1.5 text-[11px] dark:border-slate-800"
      :class="status.ok ? 'bg-white text-slate-400 dark:bg-slate-950 dark:text-slate-500' : 'bg-red-50 text-red-600 dark:bg-red-500/10 dark:text-red-400'"
    >
      <i
        class="fa-solid text-[10px]"
        :class="status.ok ? 'fa-circle-check text-amber-500' : 'fa-triangle-exclamation'"
      ></i>
      <span v-if="status.ok">{{ statusLabel }}</span>
      <span v-else class="truncate" :title="displayError">{{ displayError }}</span>
    </div>
  </div>
</template>

<script lang="ts" setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { storeToRefs } from 'pinia';
import { useI18n } from 'vue-i18n';
import { EditorState, StateEffect, StateField, RangeSetBuilder } from '@codemirror/state';
import {
  EditorView,
  Decoration,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder as cmPlaceholder,
} from '@codemirror/view';
import type { DecorationSet } from '@codemirror/view';
import { defaultKeymap, indentWithTab } from '@codemirror/commands';
import {
  bracketMatching,
  codeFolding,
  foldGutter,
  foldKeymap,
  foldService,
  indentOnInput,
  syntaxHighlighting,
} from '@codemirror/language';
import { json } from '@codemirror/lang-json';
import { HighlightStyle } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import useStore from '../../store/index.ts';
import { JSON_ERROR_EMPTY, parseDocument } from '../../utils/json.ts';
import { findMatches } from '../../utils/search.ts';

const { t: i18n } = useI18n();

const props = defineProps<{ search?: { query: string; index: number } | null }>();
const emit = defineEmits<{ (e: 'search-count', count: number): void }>();

const store = useStore();
const { format, content } = storeToRefs(store);

const editorEl = ref<HTMLElement | null>(null);
let view: EditorView | null = null;
let applyingExternal = false;
let timer: ReturnType<typeof setTimeout> | undefined;

const status = computed(() => parseDocument(content.value, format.value));
const lineCount = computed(() => (content.value ? content.value.split('\n').length : 1));
const placeholder = computed(() =>
  format.value === 'jsonl' ? i18n('raw.placeholderJsonl') : i18n('raw.placeholder'),
);
const statusLabel = computed(() => {
  if (!status.value.ok) return '';
  if (format.value === 'jsonl') {
    return i18n('raw.validJsonl', {
      count: (status.value.value as unknown[]).length,
      lines: lineCount.value,
    });
  }
  return i18n('raw.valid', { lines: lineCount.value });
});
const displayError = computed(() => {
  if (status.value.ok) return '';
  return status.value.error === JSON_ERROR_EMPTY ? i18n('json.empty') : status.value.error;
});

/* ---------------- 搜索高亮 ---------------- */
const setSearchEffect = StateEffect.define<{ query: string; index: number }>();
function buildSearchDecorations(doc: string, query: string, index: number): DecorationSet {
  const matches = findMatches(doc, query);
  if (matches.length === 0 || !query) return Decoration.none;
  const builder = new RangeSetBuilder<Decoration>();
  const current = Math.min(Math.max(index, 0), matches.length - 1);
  matches.forEach((m, i) => {
    if (m.end > m.start) {
      builder.add(
        m.start,
        m.end,
        Decoration.mark({ class: i === current ? 'cm-find-hit cm-find-hit-current' : 'cm-find-hit' }),
      );
    }
  });
  return builder.finish();
}

const searchField = StateField.define<{ decorations: DecorationSet; query: string; index: number }>({
  create() {
    return { decorations: Decoration.none, query: '', index: 0 };
  },
  update(state, tr) {
    for (const e of tr.effects) {
      if (e.is(setSearchEffect)) {
        const { query, index } = e.value;
        return { decorations: buildSearchDecorations(tr.state.doc.toString(), query, index), query, index };
      }
    }
    if (tr.docChanged && state.query) {
      return {
        ...state,
        decorations: buildSearchDecorations(tr.state.doc.toString(), state.query, state.index),
      };
    }
    if (tr.docChanged) return { ...state, decorations: state.decorations.map(tr.changes) };
    return state;
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.decorations),
});


const searchMatches = computed(() => findMatches(content.value, props.search?.query ?? ''));
const currentMatchIndex = computed(() => {
  if (searchMatches.value.length === 0) return -1;
  const index = props.search?.index ?? 0;
  return Math.min(Math.max(index, 0), searchMatches.value.length - 1);
});

watch(
  () => searchMatches.value.length,
  (count) => emit('search-count', count),
  { immediate: true },
);

function syncSearchToEditor() {
  if (!view) return;
  const query = props.search?.query ?? '';
  const index = props.search?.index ?? 0;
  view.dispatch({ effects: setSearchEffect.of({ query, index }) });
  if (!query) return;
  const matches = findMatches(view.state.doc.toString(), query);
  if (matches.length === 0) return;
  const current = Math.min(Math.max(index, 0), matches.length - 1);
  const m = matches[current];
  // 滚动到当前命中
  view.dispatch({
    effects: EditorView.scrollIntoView(m.start, { y: 'center' }),
  });
}

watch([() => props.search?.query, () => props.search?.index, () => searchMatches.value.length], () => {
  syncSearchToEditor();
});

/* ---------------- JSONL token 高亮（JSONL 非单一根值，不能用 json() 解析器） ---------------- */
function buildJsonTokenDecorations(text: string): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const tokenRe = /("(?:\\.|[^"\\])*"?)|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b|([{}[\],:])/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(text)) !== null) {
    const token = m[0];
    let cls = 'cm-json-punct';
    if (m[1] !== undefined) {
      const rest = text.slice(m.index + token.length);
      cls = /^\s*:/.test(rest) ? 'cm-json-key' : 'cm-json-string';
    } else if (m[2] !== undefined) {
      cls = 'cm-json-number';
    } else if (m[3] === 'null') {
      cls = 'cm-json-null';
    } else if (m[3] !== undefined) {
      cls = 'cm-json-bool';
    }
    builder.add(m.index, m.index + token.length, Decoration.mark({ class: cls }));
  }
  return builder.finish();
}

const jsonTokenField = StateField.define<DecorationSet>({
  create(state) {
    return buildJsonTokenDecorations(state.doc.toString());
  },
  update(deco, tr) {
    if (tr.docChanged) return buildJsonTokenDecorations(tr.state.doc.toString());
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/* ---------------- 折叠：通用括号折叠（兼容 JSON / JSONL） ---------------- */
const braceFold = foldService.of((state, lineStart, lineEnd) => {
  const line = state.doc.lineAt(lineStart);
  // 在本行中找到最后一个开启括号（{ 或 [），作为折叠起点
  let openIndex = -1;
  let openChar = '';
  for (let i = lineEnd - line.from - 1; i >= 0; i--) {
    const ch = line.text[i];
    if (ch === '{' || ch === '[') {
      openIndex = line.from + i;
      openChar = ch;
      break;
    }
  }
  if (openIndex < 0) return null;
  const closeChar = openChar === '{' ? '}' : ']';
  // 从开启括号后扫描配对的关闭括号
  const doc = state.doc.toString();
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = openIndex; i < doc.length; i++) {
    const ch = doc[i];
    if (inString) {
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) {
        const closeLine = state.doc.lineAt(i);
        if (closeLine.number <= line.number) return null;
        // 折叠从开启括号后到关闭括号所在行之前（保留关闭括号可见）
        return { from: openIndex + 1, to: closeLine.from > openIndex + 1 ? closeLine.from - 1 : i };
      }
    }
  }
  return null;
});

/* ---------------- 主题 / 高亮 ---------------- */
const jsonHighlight = syntaxHighlighting(
  HighlightStyle.define([
    { tag: t.propertyName, color: 'var(--cm-key)' },
    { tag: t.string, color: 'var(--cm-string)' },
    { tag: t.number, color: 'var(--cm-number)' },
    { tag: t.bool, color: 'var(--cm-bool)' },
    { tag: t.null, color: 'var(--cm-null)' },
    { tag: t.punctuation, color: 'var(--cm-punct)' },
    { tag: t.squareBracket, color: 'var(--cm-punct)' },
    { tag: t.brace, color: 'var(--cm-punct)' },
  ]),
);

const baseTheme = EditorView.theme({
  '&': {
    height: '100%',
    fontSize: '13px',
    backgroundColor: 'transparent',
  },
  '.cm-scroller': {
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    lineHeight: '1.6',
    overflow: 'auto',
  },
  '.cm-content': {
    padding: '12px 0',
    caretColor: '#1e293b',
  },
  '.cm-line': {
    padding: '0 12px 0 6px',
  },
  '.cm-gutters': {
    backgroundColor: 'transparent',
    borderRight: '1px solid #e2e8f0',
    color: '#cbd5e1',
    minWidth: '48px',
  },
  '.cm-lineNumbers .cm-gutterElement': {
    padding: '0 8px 0 10px',
    minWidth: '40px',
  },
  '.cm-foldGutter .cm-gutterElement': {
    padding: '0 4px',
    cursor: 'pointer',
    color: '#94a3b8',
  },
  '.cm-foldGutter .cm-gutterElement:hover': {
    color: '#475569',
  },
  '.cm-activeLine': {
    backgroundColor: 'rgba(148, 163, 184, 0.08)',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'transparent',
    color: '#94a3b8',
  },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': {
    backgroundColor: 'rgba(251, 191, 36, 0.25) !important',
  },
  '.cm-foldPlaceholder': {
    backgroundColor: '#f1f5f9',
    border: '1px solid #e2e8f0',
    color: '#64748b',
    padding: '0 6px',
    margin: '0 4px',
    borderRadius: '4px',
  },
  '.cm-tooltip': {
    border: '1px solid #e2e8f0',
    backgroundColor: '#fff',
  },
});

/* ---------------- 编辑器生命周期 ---------------- */
function buildExtensions() {
  const exts = [
    lineNumbers(),
    highlightActiveLine(),
    highlightActiveLineGutter(),
    bracketMatching(),
    codeFolding(),
    foldGutter(),
    braceFold,
    indentOnInput(),
    jsonHighlight,
    baseTheme,
    searchField,
    EditorView.lineWrapping,
    keymap.of([
      // 不绑定 mod-z/mod-y，让应用层统一处理撤销/重做
      ...defaultKeymap.filter((b) => {
        const k = b.key?.toLowerCase() ?? '';
        return k !== 'mod-z' && k !== 'mod-y' && k !== 'mod-shift-z';
      }),
      ...foldKeymap,
      indentWithTab,
    ]),
    EditorView.updateListener.of((update) => {
      if (update.docChanged && !applyingExternal) {
        const next = update.state.doc.toString();
        scheduleCommit(next);
      }
    }),
    cmPlaceholder(placeholder.value),
  ];

  // 仅对普通 JSON 启用 JSON 语言（语法高亮/结构辅助）；JSONL 多根值会误报
  if (format.value === 'json') {
    exts.push(json());
  } else {
    // JSONL：用轻量 token 高亮（多根值不适用 json() 解析器）
    exts.push(jsonTokenField);
  }

  return exts;
}

function createEditor() {
  if (!editorEl.value) return;
  destroyEditor();
  const state = EditorState.create({
    doc: content.value,
    extensions: buildExtensions(),
  });
  view = new EditorView({ state, parent: editorEl.value });
  // 初始同步搜索
  syncSearchToEditor();
}

function destroyEditor() {
  if (timer) clearTimeout(timer);
  view?.destroy();
  view = null;
}

function scheduleCommit(next: string) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => flush(next), 600);
}

function flush(next?: string) {
  if (timer) clearTimeout(timer);
  const value = next ?? view?.state.doc.toString() ?? content.value;
  if (value !== content.value) store.commit(value);
}

// 外部改动（撤销/重做、切换标签）时同步到编辑器
watch(content, (value) => {
  if (!view) return;
  const current = view.state.doc.toString();
  if (value === current) return;
  applyingExternal = true;
  view.dispatch({
    changes: { from: 0, to: current.length, insert: value },
  });
  applyingExternal = false;
  // 内容变化后重新应用搜索高亮
  syncSearchToEditor();
});

// 格式切换（json/jsonl）时重建编辑器以切换语言扩展/占位
watch(format, () => {
  const scroll = view?.scrollDOM.scrollTop ?? 0;
  createEditor();
  if (view) view.scrollDOM.scrollTop = scroll;
});

// 占位文案随语言变化，重建以更新（轻量）
watch(placeholder, () => {
  if (!view) return;
  const scroll = view.scrollDOM.scrollTop;
  const sel = view.state.selection;
  createEditor();
  if (view) {
    view.dispatch({ selection: sel });
    view.scrollDOM.scrollTop = scroll;
  }
});

onMounted(() => {
  createEditor();
});

onBeforeUnmount(() => {
  flush();
  destroyEditor();
});
</script>

<style scoped>
.raw-editor :deep(.cm-editor) {
  height: 100%;
}
.raw-editor :deep(.cm-editor.cm-focused) {
  outline: none;
}

/* 语法高亮配色（亮/暗） */
.raw-editor {
  --cm-key: #0369a1;
  --cm-string: #d97706;
  --cm-number: #059669;
  --cm-bool: #7c3aed;
  --cm-null: #94a3b8;
  --cm-punct: #64748b;
}
@media (prefers-color-scheme: dark) {
  .raw-editor {
    --cm-key: #7dd3fc;
    --cm-string: #fbbf24;
    --cm-number: #34d399;
    --cm-bool: #c4b5fd;
    --cm-null: #94a3b8;
    --cm-punct: #94a3b8;
  }
}

/* JSONL 手动 token 高亮 */
.raw-editor :deep(.cm-json-key) { color: var(--cm-key); }
.raw-editor :deep(.cm-json-string) { color: var(--cm-string); }
.raw-editor :deep(.cm-json-number) { color: var(--cm-number); }
.raw-editor :deep(.cm-json-bool) { color: var(--cm-bool); }
.raw-editor :deep(.cm-json-null) { color: var(--cm-null); }
.raw-editor :deep(.cm-json-punct) { color: var(--cm-punct); }

/* 搜索命中高亮（CM 装饰） */
.raw-editor :deep(.cm-find-hit) {
  background-color: rgba(253, 230, 138, 0.75);
  border-radius: 2px;
}
.raw-editor :deep(.cm-find-hit-current) {
  background-color: #fbbf24;
  box-shadow: 0 0 0 1px #f59e0b;
  color: #1e293b;
}

@media (prefers-color-scheme: dark) {
  .raw-editor :deep(.cm-gutters) {
    border-right-color: #1e293b;
    color: #475569;
    background-color: transparent;
  }
  .raw-editor :deep(.cm-content) {
    caret-color: #f1f5f9;
  }
  .raw-editor :deep(.cm-activeLine) {
    background-color: rgba(148, 163, 184, 0.06);
  }
  .raw-editor :deep(.cm-activeLineGutter) {
    color: #94a3b8;
  }
  .raw-editor :deep(.cm-foldPlaceholder) {
    background-color: #1e293b;
    border-color: #334155;
    color: #94a3b8;
  }
  .raw-editor :deep(.cm-find-hit) {
    background-color: rgba(245, 158, 11, 0.35);
  }
  .raw-editor :deep(.cm-find-hit-current) {
    background-color: #f59e0b;
    color: #0f172a;
    box-shadow: 0 0 0 1px #fbbf24;
  }
}
</style>
