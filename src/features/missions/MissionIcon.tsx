const paths = {
  mission: "M13 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-8M10 14l1-4 8-8 3 3-8 8-4 1Z",
  team: "M15 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM3 20v-1a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v1M18 5a3.5 3.5 0 0 1 0 6M20 14a5 5 0 0 1 2 4",
  folder: "M2 7V5a1 1 0 0 1 1-1h6l3 3h9a1 1 0 0 1 1 1v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7ZM2 10h20",
  access: "M12 2 3 6v6c0 5 6 9 9 10 3-1 9-5 9-10V6L12 2ZM12 10v3m0 3v.2",
  check: "m4 12 5 5L20 6",
  draft: "M6 3h9l5 5v12a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1ZM14 3v6h6M9 13h7m-7 4h5",
  bug: "M7 10a5 5 0 0 1 10 0v5a5 5 0 0 1-10 0v-5ZM7 11h10m-5 0v9M9 6 7 3m8 3 2-3M3 8l4 2m10 0 4-2M3 14h4m10 0h4M3 20l4-3m10 0 4 3",
  add: "M4 12h16M12 4v16",
  search: "M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0ZM16 16l5 5",
  review: "M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0ZM16 16l5 5M7 11l2 2 5-5",
};

export function MissionIcon({ name }: { name: keyof typeof paths }) {
  return <svg className="mission-icon" width="16" height="16" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={paths[name]} />
  </svg>;
}
