// tests/fixtures/repair-timeline/u320170.js — sanitized live-copy fixture for unit 320170 (rt-live-20261129).
// Personal names replaced by roles, contacts and dollar amounts removed. Generated once; edit by hand only with care.
const DATA = {
 "unit": "320170",
 "row": {
  "equipmentId": "320170",
  "operator": "TUZR",
  "domicileSite": "ABE40",
  "geofence": "ABE40",
  "lifecycleState": "Unavailable",
  "lifecycleReason": "Offsite Shop Repair",
  "vendor": "Volvo (ASIST)",
  "subVendor": "Uptime Center",
  "dealerName": "Uptime Center",
  "serviceState": "Scheduled",
  "subState": "Created",
  "workRequestId": "2face927-fdc4-41e0-8150-929d0d2255eb",
  "_offsiteWrId": "2face927-fdc4-41e0-8150-929d0d2255eb",
  "_serviceId": "2face927-fdc4-41e0-8150-929d0d2255eb",
  "serviceCategory": "UNPLANNED",
  "created": "2026-11-26T15:45:50.489Z",
  "completed": "",
  "workDuration": "3d 9h 28m",
  "issueDetails": "air bags bolt is broken",
  "issueSummary": "Air bag bolt broken; unit non-driveable.",
  "level1": "Interior",
  "level2": "Air Bags and Interior Safety Equipment",
  "cause": "",
  "correction": "",
  "make": "VOLVO",
  "model": "VNL64T300",
  "offsiteShopEventUrl": "https://volvopg.asist.decisiv.net/service_requests/1011425",
  "offsiteShopEvent": "Service Request",
  "savedOffsiteUrl": "https://volvopg.asist.decisiv.net/service_requests/1011425",
  "asistSrUrl": "https://volvopg.asist.decisiv.net/service_requests/1011425",
  "asistSource": "service_request",
  "asistLabel": "Service Request",
  "asistScrapedAt": "2026-11-29T23:14:36.479Z",
  "offsiteStage": "",
  "offsiteStageDetail": "No status set by the dealer yet",
  "offsiteStageSince": "",
  "_stageReadAt": "2026-11-29T23:28:18.935Z",
  "repairEtc": "",
  "repairEtcSource": "",
  "etcMissed": false,
  "etcSlipCount": 0,
  "etcMissCount": 0,
  "partsStatus": "",
  "partsEta": "",
  "partNumbers": "",
  "orderNumbers": "",
  "leadTime": "",
  "estimateStatus": "",
  "estimateVersion": "",
  "estimatePendingCost": "",
  "dealerCallAttempts": 0,
  "towRefs": "",
  "dealerRo": "",
  "roNumbers": "",
  "vendorWorkOrderId": "",
  "decisivCaseId": "",
  "decisivDealerId": "VASCC1",
  "reportedLocationType": "AMAZON_FACILITY",
  "reportedLocationName": "ABE40",
  "savedRepairStatus": "Ready for pickup",
  "savedPrimaryComponent": "CHASSIS",
  "savedNotes": "11/29 - Air bag bolt broken; unit non-driveable.",
  "relayFactsWr": "2face927-fdc4-41e0-8150-929d0d2255eb",
  "_factEtc": {
   "date": null,
   "kind": "repairCompletion",
   "state": "none",
   "explicitMissDate": null,
   "source": null,
   "statedAt": null,
   "snippet": "",
   "negated": false,
   "reason": null
  },
  "riskScore": 0,
  "fullConversation": "Conversation\n11/26 - fasuser4: VRE OVERRIDE: CHANGED RECOMMENDATION TO BETTER SUIT THE REPAIR REQUEST\n11/26 - RelayGarage: One-click Connect Number:\n                [phone]\n11/26 - fasuser4: https://volvopg.asist.decisiv.net/service_requests/1011425\n11/26 - fasuser6: TOW TO SHOP/DEALER via UPTIME CENTER - In Process\n11/26 - fasuser6: Created Salesforce Case # 00036725 (Only for AFP team to action Regarding to Partner setting up Return Tow unless Free Tow from Vendor) - DO NOT SET UP RETURN TOW (FLEETNET) without Confirmation from FAS or AFP Team\n11/27 - fasuser14: OEM: Unit marked as repaired and ready for pick up 11/26/26 11:02 am EST. Unit now pinging at back at site",
  "asistNotes": "--- Estimate page comments ---\n2026-11-26 16:02 Uptime Agent 12 (Uptime Center): Current Case — FAS HAS CONFIRMED WITH POC THAT UNIT IS READY FOR PICK UP\nAmazon POC: AMAZON POC\nPhone number: [phone]\nEmail: poc@example.invalid\nLocation: ABE40 @ 1132 N Irving St, Allentown, PA 18109\nUnit: 320170\nUnit ready: YES\nUnit Drive-able: NO\nCompliant: The air bags bolt is broken. Please assign to Transedge.\n\n--- Service Request responses ---\nResponses\nAccepted by Uptime Agent 12 - Uptime Center\n11/26/2026 at 11:01 am EST\nConfirmed Appointment Time: none...\nCase #: 21510464",
  "offsiteFacts": {
   "v": 2,
   "at": "2026-11-29T23:14:36.332Z",
   "wr": null,
   "estimateId": "21510464",
   "wrCreatedAt": null,
   "facts": [
    {
     "id": "f_4c59705a",
     "kind": "etcMention",
     "value": null,
     "source": "decisiv",
     "at": "2026-11-26T16:02:00.000Z",
     "author": "Uptime Agent 12",
     "side": "dealer",
     "snippet": "Current Case — FAS HAS CONFIRMED WITH POC THAT UNIT IS READY FOR PICK UP Amazon POC: AMAZON POC Phone number: [phone] Email: fasuser0@ama",
     "raw": "UNIT IS READY FOR PICK UP",
     "marker": "met",
     "chain": "repairCompletion",
     "pos": 47
    },
    {
     "id": "f_49070f09",
     "kind": "dealer",
     "value": "Uptime Center",
     "source": "decisiv",
     "at": "2026-11-26T16:02:00.000Z",
     "author": "Uptime Agent 12",
     "side": "dealer",
     "snippet": "from.location: Uptime Center",
     "raw": "Uptime Center",
     "via": "location"
    },
    {
     "id": "f_b178b0b8",
     "kind": "etcMention",
     "value": null,
     "source": "decisiv",
     "at": "2026-11-26T16:02:00.000Z",
     "author": "Amazon Coordinator 17",
     "side": "amazon",
     "snippet": "Current Case — FAS HAS CONFIRMED WITH POC THAT UNIT IS READY FOR PICK UP Amazon POC: AMAZON POC Phone number: [phone] Email: fasuser0@",
     "raw": "UNIT IS READY FOR PICK UP",
     "marker": "met",
     "chain": "repairCompletion",
     "pos": 47
    },
    {
     "id": "f_1b2e4c0f",
     "kind": "decisivDealerId",
     "value": "VASCC1",
     "source": "decisiv",
     "at": null,
     "author": null,
     "side": "dealer",
     "snippet": "estimate.dealer.id: VASCC1",
     "via": "structured",
     "raw": "VASCC1"
    },
    {
     "id": "f_76247987",
     "kind": "dealer",
     "value": "Uptime Center",
     "source": "decisiv",
     "at": null,
     "author": null,
     "side": "dealer",
     "snippet": "estimate.dealer.name: Uptime Center",
     "via": "structured",
     "raw": "Uptime Center"
    }
   ],
   "events": [
    {
     "at": "2026-11-26T16:02:00.000Z",
     "author": "Uptime Agent 12",
     "side": "dealer",
     "role": null,
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-26T16:02:00.000Z",
     "author": "Amazon Coordinator 17",
     "side": "amazon",
     "role": "other",
     "internal": false,
     "via": "system"
    }
   ],
   "dealer": {
    "id": "VASCC1",
    "name": "Uptime Center"
   },
   "partial": false
  },
  "relayFacts": {
   "v": 2,
   "at": "2026-11-30T01:13:53.795Z",
   "wr": "2face927-fdc4-41e0-8150-929d0d2255eb",
   "estimateId": null,
   "wrCreatedAt": "2026-11-26T15:45:50.489Z",
   "facts": [
    {
     "id": "f_c23aa6ed",
     "kind": "altId",
     "value": "amz-esfhdbaak33ha3",
     "source": "relay",
     "at": null,
     "author": null,
     "side": "system",
     "snippet": "alternateUniqueId: amz-esfhdbaak33ha3",
     "via": "structured",
     "raw": "amz-esfhdbaak33ha3"
    },
    {
     "id": "f_95bb1cce",
     "kind": "case",
     "value": "00036725",
     "source": "relaygarage/fas",
     "at": "2026-11-26T16:16:11.962Z",
     "author": "fasuser6",
     "side": "amazon",
     "snippet": "Created Salesforce Case # 00036725 (Only for AFP team to action Regarding to Partner setting up Return Tow unless Free Tow from Vendor) - DO",
     "raw": "00036725",
     "ns": "salesforce"
    }
   ],
   "events": [
    {
     "at": "2026-11-26T15:45:49.994Z",
     "author": "fasuser4",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-11-26T15:45:52.630Z",
     "author": "RelayGarage",
     "side": "system",
     "role": null,
     "internal": false,
     "via": "comment"
    },
    {
     "at": "2026-11-26T15:51:47.366Z",
     "author": "fasuser4",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-11-26T16:15:50.119Z",
     "author": "fasuser6",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-11-26T16:16:11.962Z",
     "author": "fasuser6",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-11-27T21:08:40.857Z",
     "author": "fasuser14",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    }
   ],
   "dealer": null,
   "partial": false,
   "wrCreatedBy": "fasuser4",
   "wrNeedBy": "2026-11-27T15:45:50.475Z",
   "wrAltId": "amz-esfhdbaak33ha3",
   "historyTrend": {
    "v": 1,
    "n": 1,
    "firstAt": "2026-11-26T15:45:50.489Z",
    "lastAt": "2026-11-26T15:45:50.489Z",
    "createOnly": true,
    "etc": {
     "available": false,
     "revisions": [],
     "slipCount": 0,
     "pullInCount": 0,
     "daySlipCount": 0,
     "dayPullInCount": 0,
     "sameDayRetimes": 0,
     "seq": [],
     "firstIso": null,
     "currentIso": null,
     "totalSlipMs": 0
    },
    "estimate": {
     "revisions": [],
     "decisions": [],
     "rejectCount": 0,
     "approveCount": 0
    },
    "vendor": {
     "changes": [
      {
       "field": "Vendor",
       "from": null,
       "to": "VOLVO",
       "op": "CREATE",
       "at": "2026-11-26T15:45:50.489Z",
       "by": "fasuser4",
       "source": "relaygarage/fas",
       "side": "amazon",
       "snippet": "Vendor: (none) -> VOLVO"
      }
     ],
     "current": "VOLVO"
    },
    "states": [
     {
      "entity": "wr",
      "state": "SCHEDULED",
      "enteredAt": "2026-11-26T15:45:50.489Z",
      "leftAt": null,
      "ms": 293283306
     }
    ]
   }
  },
  "_secondaryWRs": [],
  "repairTimeline": "11/26 - Work order created with Volvo/ASIST (Uptime Center) for air bag bolt repair. Tow to dealer initiated via Uptime Center. Salesforce case 00036725 created. Routing requested to TransEdge (not yet confirmed as assigned dealer). Return tow requires FAS/AFP confirmation — do not dispatch FLEETNET without authorization. ASIST case 21510464 accepted.\n11/26 - Uptime Center confirmed unit ready for pickup. Unit non-driveable; return tow coordination required.\n11/27 - OEM confirmed unit marked ready for pickup as of 11/26. Unit pinging back at site. Return tow pending FAS/AFP authorization."
 },
 "notesStore": {
  "timeline": "11/26 - Work order created with Volvo/ASIST (Uptime Center) for air bag bolt repair. Tow to dealer initiated via Uptime Center. Salesforce case 00036725 created. Routing requested to TransEdge (not yet confirmed as assigned dealer). Return tow requires FAS/AFP confirmation — do not dispatch FLEETNET without authorization. ASIST case 21510464 accepted.\n11/26 - Uptime Center confirmed unit ready for pickup. Unit non-driveable; return tow coordination required.\n11/27 - OEM confirmed unit marked ready for pickup as of 11/26. Unit pinging back at site. Return tow pending FAS/AFP authorization.",
  "repairStatus": "Ready for pickup",
  "issueSummary": "Air bag bolt broken; unit non-driveable.",
  "primaryComponent": "CHASSIS",
  "manualEntries": [],
  "hiddenEntries": [],
  "timelineArchive": [
   {
    "timeline": "09/28 - [Unplanned] Work order created with Amerit for inoperative windshield wiper motor and disconnected driveshaft.\n09/29 - [Unplanned] Vendor reported a completion delay while sourcing parts.\n09/29 - [Unplanned] Diagnosis: the wiper motor has failed internally and the wiper linkage is damaged, so both need replacement. The unit was towed in with the driveshaft removed, and the driveshaft must be reinstalled before the unit can return to service.\n09/29 - [Unplanned] Vendor submitted estimate for approval.\n09/29 - [Unplanned] Estimate approved. Vendor authorized to proceed with wiper motor and linkage replacement and driveshaft reinstallation.\n09/30 - [Unplanned] Waiting on the vendor for a parts ETA and a repair progress update.\n09/30 - [Planned] Planned work order is open with Amerit. No vendor updates logged yet. Awaiting vendor update.",
    "closedAt": "2026-10-11T04:28:34.929Z"
   }
  ],
  "priorHistory": "11/23 - Work order created with Amerit for cabin airbag malfunction. Unit received with keys in the ignition. Vendor diagnosed dry-rotted left and right cab air bags; repair plan is to replace both.\n11/24 - Cab air bags on order, ETA 11/25. Vendor listed delay reason as sourcing parts.\n11/25 - Vendor reported additional labor is needed on each side because of broken hardware and no cab-lift jacks. Estimate submitted and approved. Vendor authorized to proceed with repairs.",
  "_repairDoneNotifDate": "2026-11-30"
 },
 "decisivCase": null,
 "apCase": [
  {
   "case_id": "ap_3603a6ff5e07ce62",
   "unit_id": "320170",
   "state": "RECOMMENDATION_READY",
   "wo_ids_json": "{\"primary\":\"30868668-aeac-4608-a725-2ae931d49d7f\",\"secondary\":[],\"ids\":[\"30868668-aeac-4608-a725-2ae931d49d7f\"]}",
   "down_since": 1795708037154,
   "days_down": 3.3922381944444444,
   "repair_phase": "ready_for_pickup",
   "episode_key": "320170:2026-11-23",
   "episode_opened_at": 1795453264851,
   "prior_case_id": null,
   "created_at": 1795669257417,
   "updated_at": 1796001126534
  }
 ],
 "ledger": [
  {
   "ledger_id": "fl_fa8af2d3c6a7b9eb",
   "unit_id": "320170",
   "episode_key": "2face927-fdc4-41e0-8150-929d0d2255eb:none",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:320170:1795707949994:5352f604",
   "at": 1795707949994,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_f988ffdbd8ad17de",
   "unit_id": "320170",
   "episode_key": "2face927-fdc4-41e0-8150-929d0d2255eb:none",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:320170:1795708307366:84494f6c",
   "at": 1795708307366,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_d4d2c27a05415bd9",
   "unit_id": "320170",
   "episode_key": "2face927-fdc4-41e0-8150-929d0d2255eb:none",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:320170:1795709750119:0b43c9e5",
   "at": 1795709750119,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_4de2c1f2d8ace5d5",
   "unit_id": "320170",
   "episode_key": "2face927-fdc4-41e0-8150-929d0d2255eb:none",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:320170:1795709771962:a742a27c",
   "at": 1795709771962,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_ace9d3d4ae63a920",
   "unit_id": "320170",
   "episode_key": "2face927-fdc4-41e0-8150-929d0d2255eb:none",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:320170:1795813720857:4db60947",
   "at": 1795813720857,
   "updated_at": 1795979152042
  }
 ],
 "commitments": [],
 "followups": [
  {
   "followup_id": "fu_da43a62d1f40f2ff",
   "unit_id": "320170",
   "episode_key": "2face927-fdc4-41e0-8150-929d0d2255eb:21510464",
   "action": "completeFlag",
   "template": "COMPLETE_FLAG",
   "gate": "REPAIR_COMPLETE",
   "status": "closed",
   "estimate_id": "21510464",
   "fingerprint": "7aa63e66c14acf44950b29e1b68fb67b5416bef4",
   "staged_at": 1795994105674,
   "closed_at": 1795995725652,
   "close_reason": "episode_changed"
  },
  {
   "followup_id": "fu_ab2e1bc367259652",
   "unit_id": "320170",
   "episode_key": "2face927-fdc4-41e0-8150-929d0d2255eb:21510464",
   "action": "offsiteUpdate",
   "template": "OFFSITE_UPDATE",
   "gate": "REPAIR_COMPLETE",
   "status": "closed",
   "estimate_id": "21510464",
   "fingerprint": "a60fa9cdc9d74144c13b2070b9298c8f7d421614",
   "staged_at": 1795994105674,
   "closed_at": 1795995725652,
   "close_reason": "episode_changed"
  },
  {
   "followup_id": "fu_9ba49916a12c57ad",
   "unit_id": "320170",
   "episode_key": "2face927-fdc4-41e0-8150-929d0d2255eb:none",
   "action": "completeFlag",
   "template": "COMPLETE_FLAG",
   "gate": "REPAIR_COMPLETE",
   "status": "pending",
   "estimate_id": null,
   "fingerprint": "33e975834d80e05a07ad9504c92eaf37e735df22",
   "staged_at": 1795995725652,
   "closed_at": null,
   "close_reason": null
  }
 ]
};

const clone = (v) => JSON.parse(JSON.stringify(v));
export const UNIT = DATA.unit;
export const NOW = Date.parse('2026-11-30T01:30:00.000Z');
export function row(over) { return Object.assign(clone(DATA.row), over || {}); }
export function notesStore() { return clone(DATA.notesStore); }
export function decisivCase() { return DATA.decisivCase ? clone(DATA.decisivCase) : null; }
export function apCase() { return clone(DATA.apCase); }
export function ledger() { return clone(DATA.ledger); }
export function commitments() { return clone(DATA.commitments); }
export function followups() { return clone(DATA.followups); }
