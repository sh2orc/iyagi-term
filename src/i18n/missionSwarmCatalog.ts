import { missionSwarmSection as section } from "./sections/missionSwarm";

const keys = Object.keys(section.ko);

export const missionSwarmCatalog = { keys, ko: keys.map(key => section.ko[key]), en: keys.map(key => section.en[key]) };
