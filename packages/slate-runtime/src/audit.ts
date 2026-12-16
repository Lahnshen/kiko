export interface SlateAuditA11y {
  readonly landmarks: readonly string[];
  readonly headings: readonly string[];
  readonly controls: {
    readonly buttons: number;
    readonly links: number;
    readonly inputs: number;
  };
  readonly unlabeled: readonly string[];
  readonly images_missing_alt: number;
}

export interface SlateAudit {
  readonly at: number;
  readonly url: string;
  readonly title: string;
  readonly viewport: {
    readonly width: number;
    readonly height: number;
  };
  readonly scroll: {
    readonly width: number;
    readonly height: number;
  };
  readonly blank_root: boolean;
  readonly horizontal_overflow: boolean;
  readonly overflow_px: number;
  readonly zero_height_svg: number;
  readonly broken_image: number;
  readonly a11y: SlateAuditA11y;
  readonly nodes: number;
  readonly text_length: number;
}
