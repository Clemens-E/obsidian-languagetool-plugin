import { Compartment } from "@codemirror/state";
import LanguageToolPlugin from "src";
import { buildAutoCheckHandler } from "./buildAutoCheckHandler";
import { buildTableExtension, makeTooltipsExtension } from "./tableExtension";
import { buildTooltipExtension } from "./tooltipField";
import { ignoredUnderlineField, underlineField } from "./underlineStateField";

export function buildUnderlineExtension(plugin: LanguageToolPlugin) {
  const tooltipCompartment = new Compartment();

  return [
    tooltipCompartment.of(makeTooltipsExtension()),
    // ignoredUnderlineField must come before underlineField
    ignoredUnderlineField,
    underlineField,
    buildTooltipExtension(plugin),
    buildAutoCheckHandler(plugin),
    buildTableExtension(tooltipCompartment)
  ];
}
