'use strict';

const codes = ['g', 'z', 'p', 'h'];

const edition = {
  g: '2026-10-05',
  p: '2026-11-09',
  z: '2026-06-30',
  h: '2022-05-09',
};

const collectionMeta = {
  g: { folder: 'general-bylaws', title: 'General By-Laws' },
  p: { folder: 'parking-and-traffic', title: 'Parking and Traffic' },
  z: { folder: 'zoning', title: 'Zoning By-Laws' },
  h: { folder: 'harbor', title: 'Pier, Mooring and Harbor' },
};

const printedIndexes = {
  g: [2, 4, 5, 6, 7],
  p: [2, 3],
  z: [3],
  h: [2],
};

const topics = {
  g: [
    [1, 'Legislative history'],
    [8, 'Interpretation & adoption'],
    [9, 'Penalties & enforcement'],
    [11, 'Public documents'],
    [12, 'Town meeting & elections'],
    [15, 'Town boards'],
    [20, 'Finance, employment & fees'],
    [26, 'Domestic partnerships'],
    [27, 'Business licensing'],
    [32, 'Specific business regulations'],
    [37, 'Signs & building regulations'],
    [46, 'Wetlands protection'],
    [55, 'Prohibited activities'],
    [77, 'Water use restrictions'],
    [79, 'Local historic district'],
    [90, 'Trees'],
    [94, 'Climate policy'],
    [95, 'Blighted properties'],
    [99, 'Schedule A · Fines'],
  ],
  z: [
    [1, 'Adoption history'],
    [5, 'Definitions'],
    [15, 'District regulations'],
    [16, 'Seashore district'],
    [24, 'Health care overlay district'],
    [43, 'General requirements'],
    [49, 'Special regulations'],
    [63, 'Administration'],
    [67, 'Growth management'],
    [72, 'Wireless towers & facilities'],
    [88, 'Ground-mounted solar'],
    [92, 'Shank Painter district'],
    [123, 'Tier-specific design standards'],
    [127, 'District administration'],
    [129, 'District zoning map'],
    [130, 'Amendments'],
  ],
  p: [
    [1, 'Revisions'],
    [4, 'Definitions'],
    [6, 'Public officials'],
    [11, 'Snow removal'],
    [12, 'Parking restrictions'],
    [20, 'Resident parking'],
    [21, 'EV charging & idle fees'],
    [22, 'Fees & fines'],
    [24, 'Parking permits'],
    [31, 'Municipal parking lots'],
    [33, 'Vehicle operation'],
    [35, 'Speed limits & stop signs'],
    [39, 'Bicycles & scooters'],
    [42, 'Traffic rules'],
    [47, 'Curb cuts'],
    [48, 'MacMillan Pier parking'],
    [50, 'Traffic hearings'],
    [51, 'State statutes & procedures'],
    [54, 'Bicycle regulations'],
    [57, 'Street occupancy permits'],
  ],
  h: [
    [1, 'Amendments'],
    [3, 'MacMillan Pier'],
    [8, 'Use of the pier'],
    [11, 'Public access & parking'],
    [13, 'Passenger vessels'],
    [14, 'Commercial dockage'],
    [20, 'Seafood handling'],
    [21, 'Pollution & enforcement'],
    [23, 'Dinghy dock'],
    [25, 'Live-aboards'],
    [26, 'Mooring rules'],
    [27, 'Mooring permits & fees'],
    [30, 'Mooring equipment'],
    [33, 'Rentals & anchorage'],
    [36, 'Provincetown Harbor'],
    [37, 'Beaches'],
    [38, 'West End ramp'],
    [42, 'Fee schedules'],
    [51, 'Wait list procedures'],
    [55, 'Pier map'],
  ],
};

function tidy(x) {
  return x.replace(/\s+/g, ' ').trim();
}

function titleAt(c, n) {
  return topics[c].filter(([p]) => p <= n).at(-1)[1];
}

function slug(t) {
  return t.toLowerCase().replace(/[^a-z0-9]+/g, '-');
}

module.exports = {
  codes,
  edition,
  collectionMeta,
  printedIndexes,
  topics,
  tidy,
  titleAt,
  slug,
};
