export type GeneratedFile = {
  path: string;
  content: string | Uint8Array;
  binary?: boolean;
};

export type ConversionOptions = {
  projectName: string;
  /** Write data: URIs out to /public/assets instead of keeping them inline. */
  extractAssets: boolean;
  /** Drop captured <script>s instead of replaying them through HydrateRuntime. */
  removeScripts: boolean;
  keepComments: boolean;
  includeReport: boolean;
  /** Split the page into one component file per top-level section. */
  splitComponents: boolean;
  /**
   * The page's original URL. Relative src/href/url() references are resolved
   * against it so images, fonts and stylesheets keep loading after conversion.
   */
  baseUrl?: string;
};

export type ConversionStats = {
  assetCount: number;
  styleBlockCount: number;
  scriptCount: number;
  removedEventAttrs: number;
  nodeCount: number;
  dataUriCount: number;
  componentCount: number;
};

export type GeneratedProject = {
  projectName: string;
  title: string;
  files: GeneratedFile[];
  stats: ConversionStats;
  /** Things the conversion could not carry over 1:1 and a human/agent should review. */
  warnings: string[];
  viewerHtml: string;
};

export type LogEntry = {
  kind: string;
  detail: string;
};

export type AiRename = {
  from: string;
  to: string;
};
