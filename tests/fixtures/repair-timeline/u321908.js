// tests/fixtures/repair-timeline/u321908.js — sanitized live-copy fixture for unit 321908 (rt-live-20261129).
// Personal names replaced by roles, contacts and dollar amounts removed. Generated once; edit by hand only with care.
const DATA = {
 "unit": "321908",
 "row": {
  "equipmentId": "321908",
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
  "workRequestId": "983a3fb5-0eff-4380-a18f-07b836ddd53e",
  "_offsiteWrId": "983a3fb5-0eff-4380-a18f-07b836ddd53e",
  "_serviceId": "983a3fb5-0eff-4380-a18f-07b836ddd53e",
  "serviceCategory": "UNPLANNED",
  "created": "2026-11-24T15:44:32.048Z",
  "completed": "",
  "workDuration": "5d 9h 29m",
  "issueDetails": " Windshield wipers not working / 4 way hazards not shutting off / Electrical issues",
  "issueSummary": "Windshield wipers inoperative, 4-way hazards not shutting off, and general electrical faults reported.",
  "level1": "Electrical; Body",
  "level2": "Electrical System; Wiper System; Lighting System",
  "cause": "",
  "correction": "",
  "make": "VOLVO",
  "model": "VNL64T300",
  "offsiteShopEventUrl": "https://volvopg.asist.decisiv.net/fleet/estimates/21503087",
  "offsiteShopEvent": "Fleet Estimate",
  "savedOffsiteUrl": "https://volvopg.asist.decisiv.net/fleet/estimates/21503087",
  "asistSrUrl": "https://volvopg.asist.decisiv.net/fleet/estimates/21503087",
  "asistSource": "estimate",
  "asistLabel": "Fleet Estimate",
  "asistScrapedAt": "2026-11-30T01:13:09.328Z",
  "offsiteStage": "",
  "offsiteStageDetail": "No status set by the dealer yet",
  "offsiteStageSince": "",
  "_stageReadAt": "2026-11-30T01:13:09.670Z",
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
  "estimateStatus": "approved",
  "estimateVersion": 2,
  "estimatePendingCost": "",
  "dealerCallAttempts": 0,
  "towRefs": "",
  "dealerRo": "",
  "roNumbers": "",
  "vendorWorkOrderId": "",
  "decisivCaseId": "21503664",
  "decisivDealerId": "VASCC1",
  "reportedLocationType": "AMAZON_FACILITY",
  "reportedLocationName": "ABE40",
  "savedRepairStatus": "Ready for pickup",
  "savedPrimaryComponent": "ELECTRICAL",
  "savedNotes": "11/29 - Windshield wipers inoperative, 4-way hazards not shutting off, and general electrical faults reported.",
  "relayFactsWr": "983a3fb5-0eff-4380-a18f-07b836ddd53e",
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
  "fullConversation": "Conversation\n11/24 - fasuser4: VRE OVERRIDE: CHANGED RECOMMENDATION TO BETTER SUIT THE REPAIR REQUEST\n11/24 - RelayGarage: One-click Connect Number:\n                [phone]\n11/24 - fasuser4: https://volvopg.asist.decisiv.net/service_requests/1010990\n11/24 - fasuser15: *Please do not set up a return tow once unit is repaired unless a free tow service is offered, if not, Amazon will work on a pickup with carrier. TY*\n11/24 - fasuser15: Salesforce case 00036556 created to track potential carrier pickup, do not set up return tow, and for any questions reach out to FAS or FAS Buddy directly\n11/25 - fasuser16: Estimate submitted to OEM Estimates\n11/26 - fasuser17: Approved V1 [amount]. Hazard switch, passenger window, batteries x4, coolant leak diag, 5th wheel grease. Wiper recall + ABS ECU warranty at [amount]. ISX12N CNG task force.\n11/27 - fasuser0: https://volvopg.asist.decisiv.net/fleet/estimates/21503087\n11/27 - fasuser17: Approved V2 [amount] (+[amount] from V1). Coolant cap added after pressure test, no additional leaks. Repairs complete, road test passed, Asset Ready. Recalls C0306 + C0402 at [amount]. ISX12N CNG.",
  "asistNotes": "2026-11-27 21:54 Amazon Coordinator 0 (Amazon Middle Mile Cng): Case #21503664 — Thank you\n2026-11-27 21:42 Dealer Advisor 10 (Gabrielli Truck Sales - Bloomsbury NJ (Volvo)): Case #21503664 — Asset is Ready.\nNOTE: Good afternoon,\nThe repairs are complete, the truck passed the road test and is ready for pickup.  You may receive a survey from Mack/Volvo, if you wouldn't mind, please take a minute to let Mack know how we did. Mack is putting a lot of value in these surveys, and we appreciate hearing about your experience with us. Thank you for your business.\n2026-11-27 21:40 Amazon Coordinator 0 (Amazon Middle Mile Cng): Case #21503664 — can we get an etr?\n2026-11-27 21:13 estimate evaluators (Amazon Middle Mile Cng): Case #21503664 — Estimate approved, total authorized [amount]. Thank you for the thorough work and the road test confirmation.\n2026-11-26 14:21 Amazon Coordinator 15 (Amazon Middle Mile Cng): Case #21503664 — Estimate reviewed and approved. Total authorized: [amount]. Proceed with repairs. Parts in stock per your note.\n2026-11-25 19:00 Uptime Agent 3 (Uptime Center): Case #21503664 — Approval Requested for the estimate version 1. Total [amount].\nView the estimate.\nNOTE: Good morning,\nPlease see the attached estimate for the repairs needed as well as some other issues we have found. The passenger window does not open or close, the 5th wheel needs to be cleaned and greased, 3 out of 4 batteries are all testing weak and the truck had to be jumped to get it started today, the hazard lights are not working due to a bad switch. The parts to complete these repairs are in stock. We did also find that coolant is coming out of the cap on the reservoir and has pressure, we are requesting diagnostic time to pressure test to determine the cause. Please advise how to proceed, thank you\nRepair status set to Pending Approval.\n2026-11-24 17:12 Uptime Agent 5 (Uptime Center): Current Case — Mechanics Plus Towing Transport will be towing unit\n\nFrom:  1132 N Irving St, Allentown, PA 18109\nTo:  Gabrielli Truck Sales & Service 963 NJ-173, Bloomsbury, NJ 08804\nETA:  60 mins\n2026-11-24 15:50 Uptime Agent 12 (Uptime Center): Current Case — FAS HAS CONFIRMED WITH POC THAT UNIT IS READY FOR PICK UP\nAmazon POC: AMAZON POC\nPhone number: [phone]\nEmail: poc@example.invalid\nLocation: ABE40 @ 1132 N Irving St, Allentown, PA 18109\nUnit: 321908\nKey location: ignition\nGate Code: none\nUnit ready: YES\nUnit Drive-able: NO\nCompliant: wipers inoperative, 4-ways not shutting off, general electrical. Please assign to Gabrielli Truck Sales & Service @ 963 NJ-173, Bloomsbury, NJ 08804",
  "offsiteFacts": {
   "v": 2,
   "at": "2026-11-30T01:13:08.330Z",
   "wr": null,
   "estimateId": "21503087",
   "wrCreatedAt": null,
   "facts": [
    {
     "id": "f_902793b6",
     "kind": "etcMention",
     "value": null,
     "source": "decisiv",
     "at": "2026-11-24T15:50:00.000Z",
     "author": "Uptime Agent 12",
     "side": "dealer",
     "snippet": "Current Case — FAS HAS CONFIRMED WITH POC THAT UNIT IS READY FOR PICK UP Amazon POC: AMAZON POC Phone number: [phone] Email: fasuser0@ama",
     "raw": "UNIT IS READY FOR PICK UP",
     "marker": "met",
     "chain": "repairCompletion",
     "pos": 47
    },
    {
     "id": "f_0d550eb8",
     "kind": "dealer",
     "value": "Uptime Center",
     "source": "decisiv",
     "at": "2026-11-24T15:50:00.000Z",
     "author": "Uptime Agent 12",
     "side": "dealer",
     "snippet": "from.location: Uptime Center",
     "raw": "Uptime Center",
     "via": "location"
    },
    {
     "id": "f_3f5f29cb",
     "kind": "etcMention",
     "value": null,
     "source": "decisiv",
     "at": "2026-11-24T15:50:00.000Z",
     "author": "Amazon Coordinator 17",
     "side": "amazon",
     "snippet": "Current Case — FAS HAS CONFIRMED WITH POC THAT UNIT IS READY FOR PICK UP Amazon POC: AMAZON POC Phone number: [phone] Email: fasuser0@",
     "raw": "UNIT IS READY FOR PICK UP",
     "marker": "met",
     "chain": "repairCompletion",
     "pos": 47
    },
    {
     "id": "f_749e082a",
     "kind": "case",
     "value": "21503629",
     "source": "decisiv",
     "at": "2026-11-24T17:07:00.000Z",
     "author": "Uptime Agent 5",
     "side": "oem",
     "snippet": "Case #21503629 — Adding For Service",
     "raw": "21503629",
     "ns": "decisivCase"
    },
    {
     "id": "f_e5aacc88",
     "kind": "case",
     "value": "21503664",
     "source": "decisiv",
     "at": "2026-11-24T17:10:00.000Z",
     "author": "Uptime Agent 5",
     "side": "oem",
     "snippet": "Case #21503664 — the advisor in service advised the following ~ Shop Lead Time: Today or Tomorrow ~ Compliant: wipers inoperative, 4-ways",
     "raw": "21503664",
     "ns": "decisivCase"
    },
    {
     "id": "f_1f468e73",
     "kind": "case",
     "value": "21503664",
     "source": "decisiv",
     "at": "2026-11-24T20:56:00.000Z",
     "author": "Dealer Advisor 10",
     "side": "dealer",
     "snippet": "Case #21503664 — Unit 321908 was checked in at Gabrielli Truck Sales - Bloomsbury NJ (Volvo). Arrival time: 11/24/2026 at 07:30 pm EST. NO",
     "raw": "21503664",
     "ns": "decisivCase"
    },
    {
     "id": "f_4b0fb164",
     "kind": "dealer",
     "value": "Gabrielli Truck Sales - Bloomsbury NJ (Volvo)",
     "source": "decisiv",
     "at": "2026-11-24T20:56:00.000Z",
     "author": "Dealer Advisor 10",
     "side": "dealer",
     "snippet": "from.location: Gabrielli Truck Sales - Bloomsbury NJ (Volvo)",
     "raw": "Gabrielli Truck Sales - Bloomsbury NJ (Volvo)",
     "via": "location"
    },
    {
     "id": "f_f6eae2d1",
     "kind": "case",
     "value": "21503664",
     "source": "decisiv",
     "at": "2026-11-25T16:38:00.000Z",
     "author": "Dealer Advisor 10",
     "side": "dealer",
     "snippet": "Case #21503664 — Approval Requested for the estimate version 1. Total [amount]. View the estimate. NOTE: Good morning, Please see the att",
     "raw": "21503664",
     "ns": "decisivCase"
    },
    {
     "id": "f_2faa83c4",
     "kind": "case",
     "value": "21503664",
     "source": "decisiv",
     "at": "2026-11-25T19:00:00.000Z",
     "author": "Uptime Agent 3",
     "side": "oem",
     "snippet": "Case #21503664 — Approval Requested for the estimate version 1. Total [amount]. View the estimate. NOTE: Good morning, Please see the attac",
     "raw": "21503664",
     "ns": "decisivCase"
    },
    {
     "id": "f_fa7456c4",
     "kind": "case",
     "value": "21503664",
     "source": "decisiv",
     "at": "2026-11-26T14:21:00.000Z",
     "author": "Amazon Coordinator 15",
     "side": "amazon",
     "snippet": "Case #21503664 — Estimate reviewed and approved. Total authorized: [amount]. Proceed with repairs. Parts in stock per your note.",
     "raw": "21503664",
     "ns": "decisivCase"
    },
    {
     "id": "f_ccb004d8",
     "kind": "estimate",
     "value": null,
     "source": "decisiv",
     "at": "2026-11-26T14:21:00.000Z",
     "author": "Amazon Coordinator 15",
     "side": "amazon",
     "snippet": "Case #21503664 — Estimate reviewed and approved. Total authorized: [amount]. Proceed with repairs. Parts in stock per your note.",
     "raw": null,
     "amountStatus": "approved"
    },
    {
     "id": "f_7970aad9",
     "kind": "estimate",
     "value": null,
     "source": "decisiv",
     "at": "2026-11-26T14:21:00.000Z",
     "author": "Amazon Coordinator 15",
     "side": "amazon",
     "snippet": "context: estimate_approved v2",
     "via": "structured",
     "raw": null,
     "amountStatus": "approved",
     "v": 2,
     "marker": "approved"
    },
    {
     "id": "f_fdf7dd02",
     "kind": "case",
     "value": "21503664",
     "source": "decisiv",
     "at": "2026-11-27T21:04:00.000Z",
     "author": "Dealer Advisor 10",
     "side": "dealer",
     "snippet": "Case #21503664 — Asset is Ready. NOTE: Good afternoon, The repairs are complete, the truck passed the road test and is ready for pickup. Y",
     "raw": "21503664",
     "ns": "decisivCase"
    },
    {
     "id": "f_a0129138",
     "kind": "etcMention",
     "value": null,
     "source": "decisiv",
     "at": "2026-11-27T21:04:00.000Z",
     "author": "Dealer Advisor 10",
     "side": "dealer",
     "snippet": "Case #21503664 — Asset is Ready. NOTE: Good afternoon, The repairs are complete, the truck passed the road test and is ready for pickup. Y",
     "raw": "repairs are complete",
     "marker": "met",
     "chain": "repairCompletion",
     "pos": 60
    },
    {
     "id": "f_854e2b08",
     "kind": "case",
     "value": "21503664",
     "source": "decisiv",
     "at": "2026-11-27T21:12:00.000Z",
     "author": "estimate evaluators",
     "side": "amazon",
     "snippet": "Case #21503664 — The estimate was approved by estimate evaluators - Amazon Middle Mile Cng. Estimate version 2, total [amount]. View the",
     "raw": "21503664",
     "ns": "decisivCase"
    },
    {
     "id": "f_c6dd4de5",
     "kind": "case",
     "value": "21503664",
     "source": "decisiv",
     "at": "2026-11-27T21:13:00.000Z",
     "author": "estimate evaluators",
     "side": "amazon",
     "snippet": "Case #21503664 — Estimate approved, total authorized [amount]. Thank you for the thorough work and the road test confirmation.",
     "raw": "21503664",
     "ns": "decisivCase"
    },
    {
     "id": "f_a2ea1aba",
     "kind": "case",
     "value": "21503664",
     "source": "decisiv",
     "at": "2026-11-27T21:40:00.000Z",
     "author": "Amazon Coordinator 0",
     "side": "amazon",
     "snippet": "Case #21503664 — can we get an etr?",
     "raw": "21503664",
     "ns": "decisivCase"
    },
    {
     "id": "f_c6f9d08a",
     "kind": "case",
     "value": "21503664",
     "source": "decisiv",
     "at": "2026-11-27T21:42:00.000Z",
     "author": "Dealer Advisor 10",
     "side": "dealer",
     "snippet": "Case #21503664 — Asset is Ready. NOTE: Asset is Ready. NOTE: Good afternoon, The repairs are complete, the truck passed the road test and i",
     "raw": "21503664",
     "ns": "decisivCase"
    },
    {
     "id": "f_136aaffa",
     "kind": "etcMention",
     "value": null,
     "source": "decisiv",
     "at": "2026-11-27T21:42:00.000Z",
     "author": "Dealer Advisor 10",
     "side": "dealer",
     "snippet": "is Ready. NOTE: Asset is Ready. NOTE: Good afternoon, The repairs are complete, the truck passed the road test and is ready for pickup. Y",
     "raw": "repairs are complete",
     "marker": "met",
     "chain": "repairCompletion",
     "pos": 82
    },
    {
     "id": "f_017086b0",
     "kind": "case",
     "value": "21503664",
     "source": "decisiv",
     "at": "2026-11-27T21:54:00.000Z",
     "author": "Amazon Coordinator 0",
     "side": "amazon",
     "snippet": "Case #21503664 — Thank you",
     "raw": "21503664",
     "ns": "decisivCase"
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
     "at": "2026-11-24T15:50:00.000Z",
     "author": "Uptime Agent 12",
     "side": "dealer",
     "role": null,
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-24T15:50:00.000Z",
     "author": "Amazon Coordinator 17",
     "side": "amazon",
     "role": "other",
     "internal": false,
     "via": "system"
    },
    {
     "at": "2026-11-24T17:07:00.000Z",
     "author": "Uptime Agent 5",
     "side": "oem",
     "role": null,
     "internal": false,
     "via": "system"
    },
    {
     "at": "2026-11-24T17:10:00.000Z",
     "author": "Uptime Agent 5",
     "side": "oem",
     "role": null,
     "internal": false,
     "via": "system"
    },
    {
     "at": "2026-11-24T17:12:00.000Z",
     "author": "Uptime Agent 5",
     "side": "dealer",
     "role": null,
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-24T20:56:00.000Z",
     "author": "Dealer Advisor 10",
     "side": "dealer",
     "role": "service_advisor",
     "internal": false,
     "via": "system"
    },
    {
     "at": "2026-11-25T16:38:00.000Z",
     "author": "Dealer Advisor 10",
     "side": "dealer",
     "role": "service_advisor",
     "internal": false,
     "via": "system"
    },
    {
     "at": "2026-11-25T19:00:00.000Z",
     "author": "Uptime Agent 3",
     "side": "oem",
     "role": "customer_service_representative",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-26T14:21:00.000Z",
     "author": "Amazon Coordinator 15",
     "side": "amazon",
     "role": "field_service_advisor",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-26T14:21:00.000Z",
     "author": "Amazon Coordinator 15",
     "side": "amazon",
     "role": "field_service_advisor",
     "internal": true,
     "via": "system"
    },
    {
     "at": "2026-11-27T21:04:00.000Z",
     "author": "Dealer Advisor 10",
     "side": "dealer",
     "role": "service_advisor",
     "internal": false,
     "via": "system"
    },
    {
     "at": "2026-11-27T21:12:00.000Z",
     "author": "estimate evaluators",
     "side": "amazon",
     "role": "account_manager",
     "internal": true,
     "via": "system"
    },
    {
     "at": "2026-11-27T21:13:00.000Z",
     "author": "estimate evaluators",
     "side": "amazon",
     "role": "account_manager",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-27T21:40:00.000Z",
     "author": "Amazon Coordinator 0",
     "side": "amazon",
     "role": null,
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-27T21:42:00.000Z",
     "author": "Dealer Advisor 10",
     "side": "dealer",
     "role": "service_advisor",
     "internal": false,
     "via": "system"
    },
    {
     "at": "2026-11-27T21:42:00.000Z",
     "author": "Dealer Advisor 10",
     "side": "dealer",
     "role": "service_advisor",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-27T21:54:00.000Z",
     "author": "Amazon Coordinator 0",
     "side": "amazon",
     "role": null,
     "internal": false,
     "via": "note"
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
   "at": "2026-11-30T01:14:03.269Z",
   "wr": "983a3fb5-0eff-4380-a18f-07b836ddd53e",
   "estimateId": null,
   "wrCreatedAt": "2026-11-24T15:44:32.048Z",
   "facts": [
    {
     "id": "f_c776d0d5",
     "kind": "altId",
     "value": "amz-h6n3b744k9esx8",
     "source": "relay",
     "at": null,
     "author": null,
     "side": "system",
     "snippet": "alternateUniqueId: amz-h6n3b744k9esx8",
     "via": "structured",
     "raw": "amz-h6n3b744k9esx8"
    },
    {
     "id": "f_51ab0997",
     "kind": "case",
     "value": "00036556",
     "source": "relaygarage/fas",
     "at": "2026-11-24T17:17:17.299Z",
     "author": "fasuser15",
     "side": "amazon",
     "snippet": "Salesforce case 00036556 created to track potential carrier pickup, do not set up return tow, and for any questions reach out to FAS or FAS",
     "raw": "00036556",
     "ns": "salesforce"
    },
    {
     "id": "f_91c0f5ed",
     "kind": "estimate",
     "value": null,
     "source": "relaygarage/approver",
     "at": "2026-11-26T14:22:22.492Z",
     "author": "fasuser17",
     "side": "amazon",
     "snippet": "Approved V1 [amount]. Hazard switch, passenger window, batteries x4, coolant leak diag, 5th wheel grease. Wiper recall + ABS ECU warranty a",
     "raw": null,
     "amountStatus": "approved",
     "v": 1
    },
    {
     "id": "f_524f31ab",
     "kind": "estimate",
     "value": null,
     "source": "relaygarage/approver",
     "at": "2026-11-27T21:13:13.405Z",
     "author": "fasuser17",
     "side": "amazon",
     "snippet": "Approved V2 [amount] (+[amount] from V1). Coolant cap added after pressure test, no additional leaks. Repairs complete, road test passed, Ass",
     "raw": null,
     "amountStatus": "approved",
     "v": 2
    }
   ],
   "events": [
    {
     "at": "2026-11-24T15:44:31.588Z",
     "author": "fasuser4",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-11-24T15:44:32.740Z",
     "author": "RelayGarage",
     "side": "system",
     "role": null,
     "internal": false,
     "via": "comment"
    },
    {
     "at": "2026-11-24T15:49:50.484Z",
     "author": "fasuser4",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-11-24T16:29:14.771Z",
     "author": "fasuser15",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-11-24T17:17:17.299Z",
     "author": "fasuser15",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-11-25T19:36:01.985Z",
     "author": "fasuser16",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-11-26T14:22:22.492Z",
     "author": "fasuser17",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-11-27T19:18:27.796Z",
     "author": "fasuser0",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-11-27T21:13:13.405Z",
     "author": "fasuser17",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    }
   ],
   "dealer": null,
   "partial": false,
   "wrCreatedBy": "fasuser4",
   "wrNeedBy": "2026-11-25T15:44:32.034Z",
   "wrAltId": "amz-h6n3b744k9esx8",
   "historyTrend": {
    "v": 1,
    "n": 1,
    "firstAt": "2026-11-24T15:44:32.048Z",
    "lastAt": "2026-11-24T15:44:32.048Z",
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
       "at": "2026-11-24T15:44:32.048Z",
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
      "enteredAt": "2026-11-24T15:44:32.048Z",
      "leftAt": null,
      "ms": 466171221
     }
    ]
   }
  },
  "_secondaryWRs": [
   {
    "workRequestId": "ccdfcac8-393e-485f-a6ca-3c9e23c9695b",
    "vendor": "Amerit",
    "serviceState": "Scheduled",
    "subState": "Created",
    "serviceCategory": "UNPLANNED",
    "issueDetails": " Windshield wipers not working / 4 way hazards not shutting off / Electrical issues",
    "level1": "Electrical; Body",
    "level2": "Electrical System; Wiper System; Lighting System",
    "created": "2026-11-20T18:40:36.256Z",
    "completed": "",
    "_wrType": "unplanned",
    "fullConversation": "Conversation\n11/20 - RelayGarage: One-click Connect Number:\n                [phone]\n11/21 - fasuser0: WO created 11/20 and assigned to Amerit for electrical diagnosis and repair (wipers not working, hazards not shutting off, general electrical issues). WO is in Scheduled state and the unit has been down about 20h. Amerit has not posted an update - No weekend techs on site.\n11/27 - fasuser18: @Amerit Can we please get an update on repair status, thank you.\n11/27 - fasuser18: W/NRA : Reached out to Vendor for Update on ETC for Repairs"
   }
  ],
  "repairTimeline": "11/20 - [Unplanned #2] Work order created and assigned to Amerit for electrical diagnosis and repair (wipers inoperative, hazards not shutting off, general electrical issues).\n11/21 - [Unplanned #2] Work order remains in Scheduled state. No Amerit update logged; no weekend technicians on site.\n11/22-11/23 - [no update logged]\n11/24 - [Unplanned] Work order created with Volvo (ASIST case 21503664). Repair recommendation updated to better suit the repair request. Unit confirmed ready for tow at ABE40, key in ignition, not drivable. Assignment requested to Gabrielli Bloomsbury.\n11/24 - [Unplanned] Salesforce case 00036556 opened to track potential carrier pickup. Vendor instructed not to arrange a return tow unless a free tow service is offered.\n11/24 - [Unplanned] Tow dispatched to move unit from ABE40 to Gabrielli Bloomsbury.\n11/25 - [Unplanned] Dealer submitted estimate V1 to OEM Estimates. Findings: passenger window inoperative, 5th wheel needs cleaning and grease, 3 of 4 batteries testing weak (unit needed a jump start), hazard switch failed. Coolant venting under pressure from reservoir cap; pressure-test diagnostic time requested. Parts in stock. Status set to Pending Approval.\n11/26 - [Unplanned] Estimate V1 approved. Scope: hazard switch, passenger window, batteries x4, coolant leak diagnostic, 5th wheel grease. Wiper recall and ABS ECU covered under warranty. Vendor authorized to proceed.\n11/27 - [Unplanned] Revised estimate V2 approved. Coolant cap added after pressure test; no additional leaks found. Recalls C0306 and C0402 covered at no charge.\n11/27 - [Unplanned #2] Repair status and ETC requested from Amerit. No vendor response logged.\n11/27 - [Unplanned] ETR requested from dealer. Dealer confirmed repairs complete, road test passed, and unit ready for pickup. Waiting on carrier pickup via Salesforce case 00036556 (no return tow). not included in approved scope.\n11/27 Vendor: Vendor completed repairs 11/27 (per Gabrielli Truck Sales Bloomsbu email 11/27) [em:0381701d]"
 },
 "notesStore": {
  "timeline": "11/20 - [Unplanned #2] Work order created and assigned to Amerit for electrical diagnosis and repair (wipers inoperative, hazards not shutting off, general electrical issues).\n11/21 - [Unplanned #2] Work order remains in Scheduled state. No Amerit update logged; no weekend technicians on site.\n11/22-11/23 - [no update logged]\n11/24 - [Unplanned] Work order created with Volvo (ASIST case 21503664). Repair recommendation updated to better suit the repair request. Unit confirmed ready for tow at ABE40, key in ignition, not drivable. Assignment requested to Gabrielli Bloomsbury.\n11/24 - [Unplanned] Salesforce case 00036556 opened to track potential carrier pickup. Vendor instructed not to arrange a return tow unless a free tow service is offered.\n11/24 - [Unplanned] Tow dispatched to move unit from ABE40 to Gabrielli Bloomsbury.\n11/25 - [Unplanned] Dealer submitted estimate V1 to OEM Estimates. Findings: passenger window inoperative, 5th wheel needs cleaning and grease, 3 of 4 batteries testing weak (unit needed a jump start), hazard switch failed. Coolant venting under pressure from reservoir cap; pressure-test diagnostic time requested. Parts in stock. Status set to Pending Approval.\n11/26 - [Unplanned] Estimate V1 approved. Scope: hazard switch, passenger window, batteries x4, coolant leak diagnostic, 5th wheel grease. Wiper recall and ABS ECU covered under warranty. Vendor authorized to proceed.\n11/27 - [Unplanned] Revised estimate V2 approved. Coolant cap added after pressure test; no additional leaks found. Recalls C0306 and C0402 covered at no charge.\n11/27 - [Unplanned #2] Repair status and ETC requested from Amerit. No vendor response logged.\n11/27 - [Unplanned] ETR requested from dealer. Dealer confirmed repairs complete, road test passed, and unit ready for pickup. Waiting on carrier pickup via Salesforce case 00036556 (no return tow). not included in approved scope.\n11/27 Vendor: Vendor completed repairs 11/27 (per Gabrielli Truck Sales Bloomsbu email 11/27) [em:0381701d]",
  "repairStatus": "Ready for pickup",
  "issueSummary": "Windshield wipers inoperative, 4-way hazards not shutting off, and general electrical faults.",
  "primaryComponent": "ELECTRICAL",
  "manualEntries": [
   "11/27 Vendor: Vendor completed repairs 11/27 (per Gabrielli Truck Sales Bloomsbu email 11/27) [em:0381701d]"
  ],
  "hiddenEntries": [],
  "timelineArchive": [
   {
    "timeline": "08/30 - Work order created with Amerit for PM B inspection. Work in progress.\n08/31-09/02 - Awaiting vendor update.\n09/03 - PM inspection scope defined: repair reverse alarm, secure wiper motor harness, tighten loose exhaust clamps, and repair air leak. Estimate submitted for approval.\n09/03 - Estimate approved. Vendor authorized to proceed with repairs.\n09/03 - Repairs completed by technician: reverse alarm wiring repaired and verified, wiring harness secured, exhaust clamps tightened, and worn air fitting replaced with no leaks verified. Pending validation of additional work.\n09/04-09/05 - Awaiting vendor update.\n09/06 - Reactivation requested to reflect work order completion; unit pending return-to-service confirmation.",
    "closedAt": "2026-10-11T04:28:35.342Z"
   },
   {
    "timeline": "11/16 - Parts sourcing initiated for hood repair components. Parts ETA pending. [Amerit]\n11/17 - Estimate submitted for approval covering hood grill insert replacement, headlight assembly replacement, corner bumper assembly, frame mounting bracket straightening, and front bumper alignment. Estimate approved same day. Vendor authorized to proceed. [Amerit]\n11/18 - Hood repair in progress; parts ETA 11/19. Additional scope confirmed: wiper switch replaced; wiper fault requires further diagnosis. Headlight assembly replaced and verified. ADAS/VADA wiring fault diagnosed — break in wire located, repaired, and verified; CEL cleared. Repair verification completed: all confirmed repairs complete. Unit remains in Accident lifecycle per SIM AFPACCIDENT-9526; asset reactivation not attempted pending Accident lifecycle disposition. Vendor assignment currently unassigned; return-to-service requires Accident lifecycle clearance before unit can be flipped to available. FAS/AFP coordination required to close SIM AFPACCIDENT-9526 and authorize lifecycle transition.",
    "closedAt": "2026-11-19T18:50:14.237Z"
   }
  ],
  "priorHistory": "11/20 - [Unplanned #2] Work order created with Amerit for electrical diagnosis and repair; wipers inoperative, hazards not shutting off, general electrical issues. WO in Scheduled state.\n11/21 - [Unplanned #2] Work order remains Scheduled. Amerit has not posted an update; no weekend technicians on site. Pending vendor update.\n11/21 - [Unplanned #2 - Amerit] Unit down approximately 20 hours. Amerit has not posted an update; no weekend technicians on site. Awaiting vendor update.\n11/21 - [Unplanned #2 - Amerit] No vendor update posted; no weekend technicians on site. Awaiting Amerit engagement.\n11/21 - [Unplanned #2] Amerit has posted no update and has no weekend technicians on site. Unit down about 20 hours. Pending vendor update.\n11/21 - [Unplanned #2] Amerit has posted no update; no weekend technicians on site. Unit down approximately 20 hours.\n11/21 - No Amerit update posted; no weekend technicians on site; unit down approximately 20 hours.\n11/21 - [Unplanned #2] Follow-up noted; Amerit has not posted an update. No weekend technicians on site.\n11/21 - [Unplanned #2] Work order remains in Scheduled state; unit down approximately 20 hours. No Amerit update posted; no weekend technicians on site. Pending vendor update.\n11/21 - [Unplanned #2] Amerit has not posted an update; no weekend technicians on site. Unit down approximately 20 hours. Awaiting vendor update.\n11/21 - [Unplanned #2] Unit down approximately 20 hours. Amerit has not posted an update; no weekend technicians on site.\n11/21 - [Unplanned #2] Work order in Scheduled state. Amerit had not posted an update and no weekend technicians were on site. Unit down about 20h.\n11/21 - [Unplanned #2] Work order in Scheduled state. Amerit has not posted an update; no weekend technicians on site. Unit down about 20 hours.\n11/21 - [Unplanned #2] Work order in Scheduled state; Amerit has not posted an update and no weekend technicians were on site. Unit down approximately 20 hours.\n11/21 - [Unplanned #2] Coordinator noted no Amerit update posted; no weekend technicians on site. Unit down approximately 20 hours. Awaiting vendor engagement.\n11/21 - [Unplanned #2 - Amerit] Work order in Scheduled state; unit down about 20 hours. No vendor update posted; no weekend technicians on site.\n11/21 - [Unplanned #2] Amerit has not posted an update; no weekend technicians on site. Unit down about 20h at that point.\n11/21 - [Unplanned #2] Unit down approximately 20 hours. Amerit has not posted an update (no weekend technicians on site). Awaiting vendor update.\n11/21 - [Unplanned #2] Unit down about 20 hours. Amerit has not posted an update; no weekend technicians on site.\n11/21 - [Unplanned #2] Work order in Scheduled state; unit down approximately 20 hours. Amerit has not posted an update (no weekend technicians on site).\n11/21 - [Unplanned #2] Work order in Scheduled state, unit down about 20 hours. Amerit has not posted an update; no weekend technicians on site.\n11/21 - [Unplanned #2] Unit down approximately 20 hours. Amerit has not posted an update; no weekend technicians on site. Awaiting vendor update.\n11/21 - [Unplanned #2] Work order remains in Scheduled state and the unit has been down about 20 hours. Amerit has posted no update; no weekend technicians are on site.\n11/21 - Work order in Scheduled state with the unit down about 20 hours; Amerit has not posted an update (no weekend technicians on site).\n11/21 - [Unplanned #2] Amerit has not posted an update; no weekend technicians on site. Unit down approximately 20 hours at time of note. No further Amerit update logged.\n11/21 - [Unplanned #2] Work order in Scheduled state; unit down about 20 hours. Amerit has not posted an update; no weekend technicians on site.\n11/21 - [Unplanned #2] Work order in Scheduled state. Unit down about 20 hours. Amerit had not posted an update and no weekend technicians were on site.\n11/21 - [Unplanned #2] Work order remains in Scheduled state; unit down approx. 20h. Amerit has not posted an update; no weekend technicians on site.\n11/21 - [Unplanned #2] Amerit has not posted an update and has no weekend technicians on site. Unit down about 20 hours. Awaiting vendor update.\n11/21 - [Unplanned #2] Work order is in Scheduled state and the unit has been down about 20 hours. Amerit has not posted an update because no weekend technicians are on site.\n11/21 - [Unplanned #2] Unit down about 20 hours; Amerit has not posted an update, and no weekend technicians are on site.\n11/21 - [Unplanned #2] Work order remains in Scheduled state. No update posted by Amerit, and no weekend technicians on site.\n11/21 - [Unplanned #2] No Amerit update received; coordinator noted no weekend technicians on site. Awaiting technician assignment and diagnosis.\n11/21 - [Unplanned #2] Unit down about 20 hours. Amerit has not posted an update, and no weekend technicians are on site.\n11/21 - [Unplanned] No vendor update posted; no weekend technicians on site. Awaiting vendor engagement at next available shift.\n11/21 - [Unplanned #2] Work order in Scheduled state with the unit down about 20 hours. No Amerit update posted; no weekend technicians on site.\n11/21 - [Unplanned #2] Confirmed unit assigned to Amerit for electrical diagnosis. Awaiting vendor engagement.\n11/21 - [Unplanned #2] Amerit has not posted an update; no weekend technicians on site. Unit down approximately 20 hours.\n11/21 - [Unplanned #2] Coordinator confirmed unit approximately 20 hours down with no Amerit update posted. WO in Scheduled state.\n11/21 - [Unplanned #2 - Amerit] Unit down about 20 hours. Amerit has not posted an update; no weekend technicians on site.\n11/21 - [Unplanned #2] Amerit had not posted an update; no weekend technicians on site. Pending vendor response.\n11/21 - [Unplanned #2] Work order confirmed in Scheduled state. No technician update received; no weekend technicians on site.\n11/21 - [Unplanned #2] Unit down approximately 20 hours as of this entry. Amerit has not posted a diagnostic update; no weekend technicians on site.\n11/21 - [Unplanned #2 - Amerit] No technician update received; no weekend technicians on site. Pending Amerit engagement.\n11/21 - [Unplanned #2] Coordinator note logged: unit in Scheduled state; no Amerit technician update posted; no weekend technician coverage on site. Pending weekday engagement.\n11/21 - [Unplanned #2] Work order in Scheduled state; unit down about 20 hours. No Amerit update posted; no weekend technicians on site.\n11/21 - [Unplanned #2] Work order in Scheduled state; unit down approximately 20h. No Amerit update posted; no weekend technicians on site. Pending vendor update.\n11/21 - [Unplanned #2] Work order remains in Scheduled state. No update from Amerit; no weekend technicians on site. Pending vendor update.\n11/21 - [Unplanned #2] No update posted by Amerit; no weekend technicians on site. Unit down approximately 20h. Awaiting vendor update.\n11/21 - [Unplanned #2] Work order created 11/20 and assigned to Amerit for electrical diagnosis and repair (wipers inoperative, hazards not shutting off, general electrical issues). Unit in scheduled state; no weekend technicians on site.\n11/21 - [Unplanned #2 — Amerit] No update from Amerit; no weekend technicians on site. Awaiting vendor engagement.\n11/21 - [Unplanned #2] No Amerit update posted; no weekend technicians confirmed on site.\n11/21 - [Unplanned #2] Coordinator note logged: unit down approximately 20 hours as of WO creation; Amerit has not posted an update — no weekend technicians on site.\n11/21 - [Unplanned #2] Coordinator confirmed unit had been down approximately 20 hours with no Amerit update posted. Awaiting vendor engagement.\n11/21 - [Unplanned #2] Amerit confirmed no weekend technicians on site; no vendor update posted. Unit down approximately 20 hours at time of note.\n11/21 - [Unplanned #2] Internal status note logged: unit in Scheduled state with no Amerit update on record.\n11/21 - [Unplanned #2] Coordinator confirmed Amerit had not posted an update; no weekend technicians on site.\n11/21 - [Unplanned #2] Amerit has not posted an update; no weekend technicians on site. Unit down about 20 hours.\n11/21 - [Unplanned #2] WO confirmed in Scheduled state; no vendor engagement logged; no weekend technicians on site.\n11/22-11/23 - [Unplanned #2] Awaiting vendor update.",
  "_repairDoneNotifDate": "2026-11-30"
 },
 "decisivCase": {
  "estimateId": "21503087",
  "url": "https://volvopg.asist.decisiv.net/fleet/estimates/21503087",
  "host": "volvopg.asist.decisiv.net",
  "vendorKind": "volvo",
  "fleetStatus": "Open",
  "repairStatus": "none...",
  "stage": null,
  "stageStatus": null,
  "stageSince": null,
  "etr": null,
  "etrText": null,
  "createdAt": "2026-11-24T05:00:00.000Z",
  "checkedInAt": null,
  "followUpAt": null,
  "updatedAt": "2026-11-24T05:00:00.000Z",
  "roNumber": null,
  "dealerName": "Uptime Center",
  "dealerShortName": "Uptime Center",
  "dealerCity": null,
  "dealerState": null,
  "unit": "321908",
  "scrapedAt": "2026-11-29T21:45:11.302Z",
  "ok": true,
  "error": null
 },
 "apCase": [
  {
   "case_id": "ap_12d65da9c09c4e6e",
   "unit_id": "321908",
   "state": "RECOMMENDATION_READY",
   "wo_ids_json": "{\"primary\":\"983a3fb5-0eff-4380-a18f-07b836ddd53e\",\"secondary\":[\"ccdfcac8-393e-485f-a6ca-3c9e23c9695b\"]}",
   "down_since": 1795535177154,
   "days_down": 5.3929326388888885,
   "repair_phase": "ready_for_pickup",
   "episode_key": "321908:2026-11-24",
   "episode_opened_at": 1795535180865,
   "prior_case_id": null,
   "created_at": 1795569342656,
   "updated_at": 1796001126534
  }
 ],
 "ledger": [
  {
   "ledger_id": "fl_745b069500a44471",
   "unit_id": "321908",
   "episode_key": "983a3fb5-0eff-4380-a18f-07b836ddd53e:21503087",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:321908:1795535071588:5352f604",
   "at": 1795535071588,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_0bd646492fdefc6a",
   "unit_id": "321908",
   "episode_key": "983a3fb5-0eff-4380-a18f-07b836ddd53e:21503087",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:321908:1795535390484:51e2f596",
   "at": 1795535390484,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_f5d4c5aac4dfd3e0",
   "unit_id": "321908",
   "episode_key": "983a3fb5-0eff-4380-a18f-07b836ddd53e:21503087",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:321908:1795537754771:a81cddfc",
   "at": 1795537754771,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_2d6a57d26612674c",
   "unit_id": "321908",
   "episode_key": "983a3fb5-0eff-4380-a18f-07b836ddd53e:21503087",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:321908:1795540637299:5755580a",
   "at": 1795540637299,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_30bc85a9233a7305",
   "unit_id": "321908",
   "episode_key": "983a3fb5-0eff-4380-a18f-07b836ddd53e:21503087",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:321908:1795635361985:cea9c490",
   "at": 1795635361985,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_eb74f0d3fa21520d",
   "unit_id": "321908",
   "episode_key": "983a3fb5-0eff-4380-a18f-07b836ddd53e:21503087",
   "channel": "decisiv",
   "what": "asks",
   "fp": "da39a3ee5e6b4b0d3255bfef95601890afd80709",
   "keys_json": "[]",
   "facts_json": null,
   "status": "sent",
   "source": "thread",
   "source_ref": "note:321908:1795702860000:b37ff395",
   "at": 1795702860000,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_decdbe5bda75fc45",
   "unit_id": "321908",
   "episode_key": "983a3fb5-0eff-4380-a18f-07b836ddd53e:21503087",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:321908:1795702942492:ebf48c16",
   "at": 1795702942492,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_4c8f9ef406cd5380",
   "unit_id": "321908",
   "episode_key": "983a3fb5-0eff-4380-a18f-07b836ddd53e:21503087",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:321908:1795807107796:04bc85aa",
   "at": 1795807107796,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_1a0c5f2bc0529b75",
   "unit_id": "321908",
   "episode_key": "983a3fb5-0eff-4380-a18f-07b836ddd53e:21503087",
   "channel": "decisiv",
   "what": "asks",
   "fp": "da39a3ee5e6b4b0d3255bfef95601890afd80709",
   "keys_json": "[]",
   "facts_json": null,
   "status": "sent",
   "source": "thread",
   "source_ref": "note:321908:1795813980000:3df51575",
   "at": 1795813980000,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_85bbfc2d1b0eaf10",
   "unit_id": "321908",
   "episode_key": "983a3fb5-0eff-4380-a18f-07b836ddd53e:21503087",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:321908:1795813993405:1bbe93e0",
   "at": 1795813993405,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_e003c3981c08fccf",
   "unit_id": "321908",
   "episode_key": "983a3fb5-0eff-4380-a18f-07b836ddd53e:21503087",
   "channel": "decisiv",
   "what": "asks",
   "fp": "32dd64d134e4f43d4d663f8071b8ee4254105bc8",
   "keys_json": "[\"ETR\"]",
   "facts_json": null,
   "status": "sent",
   "source": "thread",
   "source_ref": "note:321908:1795815600000:deb44134",
   "at": 1795815600000,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_219736b55be4bffd",
   "unit_id": "321908",
   "episode_key": "983a3fb5-0eff-4380-a18f-07b836ddd53e:21503087",
   "channel": "decisiv",
   "what": "asks",
   "fp": "da39a3ee5e6b4b0d3255bfef95601890afd80709",
   "keys_json": "[]",
   "facts_json": null,
   "status": "sent",
   "source": "thread",
   "source_ref": "note:321908:1795816440000:0ba6a179",
   "at": 1795816440000,
   "updated_at": 1795979152042
  }
 ],
 "commitments": [],
 "followups": [
  {
   "followup_id": "fu_96e4d0f23eb9b93f",
   "unit_id": "321908",
   "episode_key": "983a3fb5-0eff-4380-a18f-07b836ddd53e:21503087",
   "action": "completeFlag",
   "template": "COMPLETE_FLAG",
   "gate": "REPAIR_COMPLETE",
   "status": "pending",
   "estimate_id": "21503087",
   "fingerprint": "a2289e34f87531d3ef56c85840b142a6d03aacdd",
   "staged_at": 1795979152042,
   "closed_at": null,
   "close_reason": null
  },
  {
   "followup_id": "fu_9a3464044546d394",
   "unit_id": "321908",
   "episode_key": "983a3fb5-0eff-4380-a18f-07b836ddd53e:21503087",
   "action": "offsiteUpdate",
   "template": "OFFSITE_UPDATE",
   "gate": "REPAIR_COMPLETE",
   "status": "pending",
   "estimate_id": "21503087",
   "fingerprint": "567143422a18ff646f2af9ea12b93f91eb6aed22",
   "staged_at": 1795979152042,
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
