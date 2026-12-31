import { cliUseSection as section } from "./sections/cliUse";

const keys = Object.keys(section.ko);

export const cliUseCatalog = { keys, ko: keys.map(key => section.ko[key]), en: keys.map(key => section.en[key]) };
