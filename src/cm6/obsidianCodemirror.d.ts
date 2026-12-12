import { NodeProp } from "@lezer/common";

declare module "@codemirror/language" {
  // Provided at runtime by Obsidian's bundled @codemirror/language
  export const tokenClassNodeProp: NodeProp<string>;
}
