import type { SectionMessages } from "./core";
import { automationSection } from "./sections/automation";

const section: SectionMessages = automationSection;
const keys = [...new Set([...Object.keys(section.ko), ...Object.keys(section.en)])];
export const automationCatalog = {
  keys,
  ko: keys.map(key => section.ko[key]),
  en: keys.map(key => section.en[key]),
};
