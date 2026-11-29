'use strict';
// Tiny JSON-file data layer. The whole database is one JSON document,
// written atomically (temp file + rename) on every change. This keeps the
// app dependency-free and portable; swap this module for SQLite later if
// volume ever demands it — all persistence goes through here.
const fs = require('fs');
const path = require('path');

function emptyDb() {
  return {
    nextId: 1,
    seq: 0, // global recorded-order counter for punches
    managerPasswordHash: null, // {salt, hash} or null = first-run setup needed
    employees: [], // {id,name,role,active,pinHash:{salt,hash}|null,linkToken,deviceTokens:[{hash,createdAt}]}
    sites: [],     // {id,name,address,lat,lng,radiusFt,tagId,active}
    punches: [],   // {id,seq,employeeId,siteId,type,ts,note,photoFile,distanceFt,withinFence,managerEntry,createdAt}
    shifts: [],    // {id,employeeId,siteId,date,start,end,note}
    attempts: [],  // {id,seq,employeeId,employeeName,siteId,siteName,type,at,lat,lng,distanceFt,radiusFt,photoFile} — geofence-rejected punches only
    settings: {},  // {alertTopic} — generated ntfy topic for outside-fence alerts (manager-only)
  };
}

class Store {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'db.json');
    this.photosDir = path.join(dataDir, 'photos');
    fs.mkdirSync(this.photosDir, { recursive: true });
    if (fs.existsSync(this.file)) {
      this.db = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      // Normalize older databases that predate newer collections.
      let changed = false;
      if (!Array.isArray(this.db.attempts)) { this.db.attempts = []; changed = true; }
      if (!this.db.settings || typeof this.db.settings !== 'object') { this.db.settings = {}; changed = true; }
      if (changed) this.save();
    } else {
      this.db = emptyDb();
      this.save();
    }
  }
  save() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.db, null, 1));
    fs.renameSync(tmp, this.file);
  }
  id() { return this.db.nextId++; }
  nextSeq() { return ++this.db.seq; }
}

module.exports = { Store, emptyDb };
