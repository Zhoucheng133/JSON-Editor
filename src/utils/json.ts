/** JSON 编辑相关的共享工具 */

import { findMatches } from "./search.ts";

export type JsonType = "string" | "number" | "boolean" | "null" | "object" | "array";

export const JSON_ERROR_EMPTY = "JSON_EMPTY";

export function jsonType(value: unknown): JsonType {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  const type = typeof value;
  if (type === "string" || type === "number" || type === "boolean") return type;
  return "object";
}

export type ParseResult = { ok: true; value: unknown } | { ok: false; error: string };

/** 文档格式：普通 JSON 或每行一条 JSON 的 JSONL（也叫 NDJSON） */
export type DocFormat = "json" | "jsonl";

export const JSONL_EXTENSIONS = ["jsonl", "ndjson"];

/** 根据文件名判断文档格式；不认识的后缀返回 null */
export function formatFromFileName(fileName: string): DocFormat | null {
  const base = fileName.split(/[\\/]/).pop() ?? fileName;
  const ext = base.split(".").pop()?.toLowerCase();
  if (!ext) return null;
  if (JSONL_EXTENSIONS.includes(ext)) return "jsonl";
  if (ext === "json") return "json";
  return null;
}

/** JSON 文件本身是 JSONL 的一个特例（单行），因此可作为兜底格式 */
export function detectFormat(text: string): DocFormat | null {
  if (parseJson(text).ok) return "json";
  if (parseJsonl(text).ok) return "jsonl";
  return null;
}

export function parseJson(text: string): ParseResult {
  const raw = text.replace(/^\uFEFF/, "").trim();
  if (!raw) return { ok: false, error: JSON_ERROR_EMPTY };
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

/** 按行解析 JSONL；空行会被忽略，错误信息保留原始行号 */
export function parseJsonl(text: string): ParseResult {
  const raw = text.replace(/^\uFEFF/, "");
  if (!raw.trim()) return { ok: false, error: JSON_ERROR_EMPTY };

  const values: unknown[] = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      values.push(JSON.parse(line));
    } catch (error) {
      return { ok: false, error: `Line ${i + 1}: ${(error as Error).message}` };
    }
  }
  return { ok: true, value: values };
}

export function parseDocument(text: string, format: DocFormat): ParseResult {
  return format === "jsonl" ? parseJsonl(text) : parseJson(text);
}

export function stringifyJson(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

/** JSONL 每行一条紧凑 JSON；非数组根节点按单条记录处理 */
export function stringifyDocument(value: unknown, format: DocFormat): string {
  if (format === "json") return stringifyJson(value);
  const items = Array.isArray(value) ? value : [value];
  const lines = items.map((item) => JSON.stringify(item === undefined ? null : item));
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

export function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export type JsonPath = (string | number)[];

export function pathKey(path: JsonPath): string {
  return JSON.stringify(path);
}

export function getAt(root: unknown, path: JsonPath): unknown {
  let current: any = root;
  for (const key of path) {
    if (current === null || current === undefined) return undefined;
    current = current[key];
  }
  return current;
}

export function parentOf(root: unknown, path: JsonPath): any {
  return path.length === 0 ? undefined : getAt(root, path.slice(0, -1));
}

/** 把值转换成指定类型，用于类型切换 */
export function convertValue(value: unknown, type: JsonType): unknown {
  switch (type) {
    case "string":
      if (value === null || value === undefined) return "";
      if (typeof value === "object") return JSON.stringify(value);
      return String(value);
    case "number": {
      if (typeof value === "number") return value;
      if (typeof value === "boolean") return value ? 1 : 0;
      const num = Number(value);
      return Number.isFinite(num) ? num : 0;
    }
    case "boolean":
      if (typeof value === "boolean") return value;
      if (typeof value === "number") return value !== 0;
      if (typeof value === "string") return value === "true" || value === "1";
      return false;
    case "null":
      return null;
    case "array":
      if (Array.isArray(value)) return value;
      // 把标量包成单元素数组，尽量不丢数据
      return value === null || value === undefined ? [] : [value];
    case "object":
      if (value !== null && typeof value === "object" && !Array.isArray(value)) return value;
      return {};
    default:
      return value;
  }
}

export type DropdownOption = { value: string; label: string; icon?: string; color?: string };

/** 数据类型选项（带图标与配色，供自绘下拉菜单使用） */
export const TYPE_OPTIONS: DropdownOption[] = [
  { value: "string", label: "字符串", icon: "fa-font", color: "#d97706" },
  { value: "number", label: "数字", icon: "fa-hashtag", color: "#059669" },
  { value: "boolean", label: "布尔", icon: "fa-toggle-on", color: "#7c3aed" },
  { value: "null", label: "null", icon: "fa-ban", color: "#94a3b8" },
  { value: "array", label: "数组", icon: "fa-list-ul", color: "#0284c7" },
  { value: "object", label: "对象", icon: "fa-cube", color: "#db2777" },
];

export const BOOL_OPTIONS: DropdownOption[] = [
  { value: "true", label: "true", icon: "fa-check", color: "#7c3aed" },
  { value: "false", label: "false", icon: "fa-xmark", color: "#94a3b8" },
];

const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };

function escapeHtml(text: string): string {
  return text.replace(/[&<>]/g, (char) => HTML_ESCAPES[char]);
}

/**
 * 给 JSON 文本生成高亮 HTML（键 / 字符串 / 数字 / 布尔 / null / 标点分色）。
 * 未闭合的字符串也会被识别，方便边输入边高亮。
 * 传入 search 时，会额外用 <mark> 包裹匹配文本，index 为当前命中下标。
 */
export function highlightJson(
  text: string,
  search?: { query: string; index?: number },
): string {
  const tokenRe =
    /("(?:\\.|[^"\\])*"?)|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b|([{}[\],:])/g;

  const matches = search?.query ? findMatches(text, search.query) : [];
  const currentIndex =
    matches.length === 0
      ? -1
      : Math.min(Math.max(search?.index ?? 0, 0), matches.length - 1);

  let html = "";
  let last = 0;
  let match: RegExpExecArray | null;
  /** 已经处理到第几个搜索命中（append 按位置递增调用） */
  let searchCursor = 0;

  const append = (start: number, end: number, cls?: string) => {
    if (end <= start) return;

    const push = (from: number, to: number, hitIndex: number | null) => {
      if (to <= from) return;
      const chunk = escapeHtml(text.slice(from, to));
      const body =
        hitIndex === null
          ? chunk
          : `<mark class="find-hit${hitIndex === currentIndex ? " find-hit-current" : ""}">${chunk}</mark>`;
      html += cls ? `<span class="${cls}">${body}</span>` : body;
    };

    while (searchCursor < matches.length && matches[searchCursor].end <= start) {
      searchCursor += 1;
    }

    let cursor = start;
    let index = searchCursor;
    while (index < matches.length && matches[index].start < end) {
      const hit = matches[index];
      const from = Math.max(hit.start, cursor);
      const to = Math.min(hit.end, end);
      if (from > cursor) push(cursor, from, null);
      if (to > from) push(from, to, index);
      cursor = Math.max(cursor, to);
      index += 1;
    }
    if (cursor < end) push(cursor, end, null);
  };

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > last) append(last, match.index);

    const token = match[0];
    let cls = "text-slate-400 dark:text-slate-500";

    if (match[1] !== undefined) {
      const rest = text.slice(match.index + token.length);
      cls = /^\s*:/.test(rest)
        ? "text-sky-700 dark:text-sky-300"
        : "text-amber-600 dark:text-amber-400";
    } else if (match[2] !== undefined) {
      cls = "text-emerald-600 dark:text-emerald-400";
    } else if (match[3] === "null") {
      cls = "text-slate-400 dark:text-slate-500";
    } else if (match[3] !== undefined) {
      cls = "text-violet-600 dark:text-violet-400";
    }

    append(match.index, match.index + token.length, cls);
    last = match.index + token.length;
  }

  if (last < text.length) append(last, text.length);
  return html;
}

/** 供表格列名等场景使用：把任意字符串变成合法的唯一键名 */
export function uniqueKey(existing: string[], base: string): string {
  if (!existing.includes(base)) return base;
  let index = 2;
  while (existing.includes(`${base}${index}`)) index += 1;
  return `${base}${index}`;
}
