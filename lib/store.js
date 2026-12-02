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
    employees: [], // {id,name,role,team:'gc'|'janitorial',active,pinHash:{salt,hash}|null,linkToken,deviceTokens:[{hash,createdAt}]} — janitorial = no work-order access at all
    customers: [], // {id,name,contactName,phone,email,officeAddress,apEmail,siteType:'multi'|'single',notes,active,createdAt} — a customer owns sites; contact fields (incl. office address + AP email) are manager-only. A 'single' customer has exactly one site, auto-created from the customer info with lat/lng null until the manager sets the location
    sites: [],     // {id,name,address,lat,lng,radiusFt,tagId,active,customerId} — customerId null = unassigned
    punches: [],   // {id,seq,employeeId,siteId,type,ts,note,photoFile,distanceFt,withinFence,lat,lng,managerEntry,createdAt,editedAt?,editedByManager?} — lat/lng = the phone's GPS at punch time (null on manager-entered punches and on records from before GPS was stored)
    tagTaps: [],   // {id,employeeId,siteId,at,usedAt} — NFC tag taps registered by an employee credential; a fresh (≤5 min) unused tap authorizes ONE clock-in/out at that tagged site and is consumed by the successful punch
    shifts: [],    // {id,employeeId,siteId,date,start,end,note}
    attempts: [],  // {id,seq,employeeId,employeeName,siteId,siteName,type,at,lat,lng,distanceFt,radiusFt,photoFile} — geofence-rejected punches only
    reports: [],   // {id,seq,employeeId,employeeName,siteId,siteName,title,body,photoFiles:[],status:'submitted'|'reviewed',createdAt,reviewedAt}
    workOrders: [], // {id,seq,siteId,title,description,assignedEmployeeIds:[],dueDate,priority,status:'open'|'in_progress'|'completed'|'cancelled',createdAt,completedAt,completedBy,completionNote,completionPhotoFile,refPhotos:[{id,file,caption,addedBy,at}]} — refPhotos are client reference photos added by the manager
    jobSessions: [], // {id,workOrderId,employeeId,startAt,endAt,note,startLat,startLng,endLat,endLng,autoClosed,managerClosed}
    receipts: [],  // {id,workOrderId,employeeId,amount,vendor,note,date,photoFile,createdAt}
    woPhotos: [],  // {id,workOrderId,employeeId,byManager,caption,photoFile,createdAt} — work-order photo gallery (multiple, any time)
    drafts: [],    // {id,employeeId,workOrderId|null,kind:'completion'|'receipt'|'report',fields:{},updatedAt} — autosaved, unsubmitted form data
    history: [],   // {id,seq,at,actorType,actorId,actorName,entityType,entityId,workOrderId,entityTitle,action,changes,snapshot} — append-only audit log, manager-only
    settings: {},  // {alertTopic, monitorKey} — generated ntfy topic + Muse monitor key (both manager-only)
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
      if (!Array.isArray(this.db.reports)) { this.db.reports = []; changed = true; }
      if (!Array.isArray(this.db.workOrders)) { this.db.workOrders = []; changed = true; }
      if (!Array.isArray(this.db.jobSessions)) { this.db.jobSessions = []; changed = true; }
      if (!Array.isArray(this.db.receipts)) { this.db.receipts = []; changed = true; }
      if (!Array.isArray(this.db.woPhotos)) { this.db.woPhotos = []; changed = true; }
      if (!Array.isArray(this.db.drafts)) { this.db.drafts = []; changed = true; }
      if (!Array.isArray(this.db.history)) { this.db.history = []; changed = true; }
      if (!Array.isArray(this.db.customers)) { this.db.customers = []; changed = true; }
      // Customers predate the office-address / AP-email / site-type
      // fields: default them ('' / '' / 'multi') without touching
      // anything else on the record.
      if (Array.isArray(this.db.customers)) {
        for (const c of this.db.customers) {
          if (typeof c.officeAddress !== 'string') { c.officeAddress = ''; changed = true; }
          if (typeof c.apEmail !== 'string') { c.apEmail = ''; changed = true; }
          if (c.siteType !== 'single' && c.siteType !== 'multi') { c.siteType = 'multi'; changed = true; }
        }
      }
      if (!Array.isArray(this.db.tagTaps)) { this.db.tagTaps = []; changed = true; }
      // Sites predate the Customers layer: normalize a missing customerId
      // to null (unassigned). Never invent a customer for existing data.
      if (Array.isArray(this.db.sites)) {
        for (const s of this.db.sites) {
          if (!('customerId' in s)) { s.customerId = null; changed = true; }
        }
      }
      // Employees predate the Teams layer: a missing/invalid team
      // normalizes to 'gc' so nobody silently loses work-order access.
      if (Array.isArray(this.db.employees)) {
        for (const e of this.db.employees) {
          if (e.team !== 'gc' && e.team !== 'janitorial') { e.team = 'gc'; changed = true; }
        }
      }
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
