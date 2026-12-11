import { z } from "zod";

const SCRIPT_BLOCK_PATTERN = /<script\b[^>]*>[\s\S]*?<\/script>/gi;
const STRAY_SCRIPT_TAG_PATTERN = /<\/?script\b[^>]*>/gi;
const TEMPLATE_EXPR_PATTERN = /\{\{[\s\S]*?\}\}/g;
const STRAY_TEMPLATE_BRACES_PATTERN = /\{\{|\}\}/g;
const SQL_COMMENT_PATTERN = /--+/g;
const SEMICOLON_PATTERN = /;/g;
const COLLAPSE_WHITESPACE_PATTERN = /\s{2,}/g;

/**
 * Strips script blocks/tags, template double-brace expressions, SQL `--` markers,
 * and semicolons `;`, normalizing and trimming whitespace cleanly.
 */
export function sanitizeChannexTitle(raw: string): string {
  return raw
    .replace(SCRIPT_BLOCK_PATTERN, " ")
    .replace(STRAY_SCRIPT_TAG_PATTERN, " ")
    .replace(TEMPLATE_EXPR_PATTERN, " ")
    .replace(STRAY_TEMPLATE_BRACES_PATTERN, " ")
    .replace(SQL_COMMENT_PATTERN, " ")
    .replace(SEMICOLON_PATTERN, " ")
    .replace(COLLAPSE_WHITESPACE_PATTERN, " ")
    .trim();
}

export const ChannexSafeTitleSchema = z
  .string()
  .transform((value) => sanitizeChannexTitle(value));
