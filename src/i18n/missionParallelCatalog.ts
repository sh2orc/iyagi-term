import { missionParallelSection as section } from "./sections/missionParallel";

const keys = Object.keys(section.ko);

export const missionParallelCatalog = { keys, ko: keys.map(key => section.ko[key]), en: keys.map(key => section.en[key]) };
