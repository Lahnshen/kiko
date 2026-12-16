import { Document } from "@tempoxyz/ds/document";

export const lint = Document.lint;
export const classes = Document.classes;
export const svgClasses = Document.svgClasses;
export const templates = Document.templates;

export type DocumentDiagnostic = ReturnType<typeof lint>[number];
export type LintRule = DocumentDiagnostic["rule"];
export type DocumentTemplate = (typeof templates)[number];
