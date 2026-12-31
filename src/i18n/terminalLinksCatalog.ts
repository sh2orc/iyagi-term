import { terminalLinksSection as section } from "./sections/terminalLinks";

const keys = Object.keys(section.ko);

export const terminalLinksCatalog = { keys, ko: keys.map(key => section.ko[key]), en: keys.map(key => section.en[key]) };
