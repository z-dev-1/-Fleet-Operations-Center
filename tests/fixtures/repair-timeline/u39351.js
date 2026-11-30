// tests/fixtures/repair-timeline/u39351.js — sanitized live-copy fixture for unit 39351 (rt-live-20261129).
// Personal names replaced by roles, contacts and dollar amounts removed. Generated once; edit by hand only with care.
const DATA = {
 "unit": "39351",
 "row": {
  "equipmentId": "39351",
  "operator": "AGNLI",
  "domicileSite": "AVP40",
  "geofence": "AVP40",
  "lifecycleState": "Unavailable",
  "lifecycleReason": "Offsite Shop Repair",
  "vendor": "Volvo (ASIST)",
  "subVendor": "M & K Truck Centers - Dunmore, PA (Volvo)",
  "dealerName": "M & K Truck Centers - Dunmore, PA (Volvo)",
  "dealerCity": "Dunmore",
  "dealerState": "PA",
  "serviceState": "Scheduled",
  "subState": "Created",
  "workRequestId": "3064d59e-65d7-471c-8fce-ce87bc947a31",
  "_offsiteWrId": "3064d59e-65d7-471c-8fce-ce87bc947a31",
  "_serviceId": "3064d59e-65d7-471c-8fce-ce87bc947a31",
  "serviceCategory": "UNPLANNED",
  "created": "2026-10-20T00:04:55.241Z",
  "completed": "",
  "workDuration": "41d 1h 9m",
  "issueDetails": "Unit presents with multiple deficiencies identified during dealer tracking: frayed driver-side seatbelt, excessive fifth wheel saddle play (video documented), excessively worn right rear outer tire, unsecured lower side step with missing mounting bolts, extremely weak batteries that failed to crank and fully discharged, windshield damage in driver field of view requiring DOT replacement, and loose driver-side door panel. Unit to be sent to nearest Volvo dealer for full inspection and repair.",
  "issueSummary": "Multiple deficiencies: frayed seatbelt, excessive fifth wheel saddle play, worn tire, loose side step, weak batteries, damaged windshield.",
  "level1": "BODY; FIFTH_WHEEL; TIRES; ELECTRICAL",
  "level2": "SEAT_ASSEMBLY; FIFTH_WHEEL_COMPONENTS; DRIVE_RIGHT_REAR_OUTSIDE; BATTERIES_AND_CABLES",
  "cause": "",
  "correction": "",
  "make": "VOLVO",
  "model": "VNR64T300",
  "offsiteShopEventUrl": "https://volvopg.asist.decisiv.net/fleet/estimates/21383146",
  "offsiteShopEvent": "Fleet Estimate",
  "savedOffsiteUrl": "https://volvopg.asist.decisiv.net/fleet/estimates/21383146",
  "asistSrUrl": "https://volvopg.asist.decisiv.net/fleet/estimates/21383146",
  "asistSource": "estimate",
  "asistLabel": "Fleet Estimate",
  "asistScrapedAt": "2026-11-29T23:13:51.769Z",
  "offsiteStage": "repair",
  "offsiteStageDetail": "Waiting",
  "offsiteStageSince": "2026-11-10T07:35:18-05:00",
  "offsiteStageHistory": [
   {
    "stage": "arrival",
    "status": "Checked-in",
    "at": "2026-10-23T09:18:28-04:00"
   },
   {
    "stage": "arrival",
    "status": "Yard (Waiting)",
    "at": "2026-10-23T09:18:32-04:00"
   },
   {
    "stage": "diagnosis",
    "status": "Diagnosing",
    "at": "2026-10-28T10:05:37-04:00"
   },
   {
    "stage": "repair",
    "status": "Hold (parts)",
    "at": "2026-10-28T13:25:46-04:00"
   },
   {
    "stage": "repair",
    "status": "Waiting",
    "at": "2026-10-28T13:59:09-04:00"
   },
   {
    "stage": "approval",
    "status": "Hold (auth)",
    "at": "2026-10-29T06:46:15-04:00"
   },
   {
    "stage": "approval",
    "status": "Approved",
    "at": "2026-11-09T17:57:57-05:00"
   },
   {
    "stage": "approval",
    "status": "Waiting",
    "at": "2026-11-10T07:32:49-05:00"
   },
   {
    "stage": "repair",
    "status": "Hold (parts)",
    "at": "2026-11-10T07:32:52-05:00"
   },
   {
    "stage": "repair",
    "status": "Waiting",
    "at": "2026-11-10T07:35:18-05:00"
   }
  ],
  "_stageReadAt": "2026-11-30T01:08:23.932Z",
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
  "dealerCallAttempts": 2,
  "towRefs": "amz-wq99wg2d4npyz8",
  "dealerRo": "",
  "roNumbers": "",
  "vendorWorkOrderId": "",
  "decisivCaseId": "21383146",
  "decisivDealerId": "AUS0014",
  "reportedLocationType": "AMAZON_FACILITY",
  "reportedLocationName": "AVP40",
  "savedRepairStatus": "Repair in progress",
  "savedPrimaryComponent": "CHASSIS",
  "savedNotes": "11/29 - Multiple deficiencies: frayed seatbelt, excessive fifth wheel saddle play, worn tire, loose side step, weak batteries, damaged windshield.",
  "relayFactsWr": "3064d59e-65d7-471c-8fce-ce87bc947a31",
  "_factEtc": {
   "date": null,
   "kind": "repairCompletion",
   "state": "none",
   "explicitMissDate": null,
   "source": "relaygarage/fas",
   "statedAt": "2026-11-23T14:14:18.709Z",
   "snippet": "",
   "negated": true,
   "reason": null
  },
  "riskScore": 0,
  "fullConversation": "Conversation\n10/19 - Z: Unit has multiple deficiencies requiring dealer inspection and repair: frayed driver-side seatbelt requiring replacement; fifth wheel excessive saddle play (video documentation provided); excessively worn right rear outer tire requiring replacement; lower side step unsecured with missing mounting bolts; batteries found switched off on arrival — after activation, batteries were extremely weak, unit failed to crank, and batteries fully discharged; windshield damage in driver field of view requiring replacement per DOT requirements; driver-side door panel loose. Additionally, windshield (BODY > GLASS ASSEMBLY) and running board/step (BODY > RUNNING BOARDS) scope noted — please include in full inspection. Requesting complete diagnosis, estimate, and repair authorization for all items. Requesting unit be picked up from domicile site AVP40 ; 98 Grove St, Dupont PA 18641 and tow unit to dealer service shop Volvo (ASIST) - M&K Truck Centers Scranton 125 Monahan Ave, Dunmore PA 18512 || AVP40 Gate Code: None || Key Location: Key with onsite staff or in unit.\n10/19 - RelayGarage: One-click Connect Number:\n                [phone]\n10/19 - fasuser0: https://volvopg.asist.decisiv.net/service_requests/1002217\n10/19 - fasuser0: https://volvopg.asist.decisiv.net/fleet/estimates/21381573\n10/20 - fasuser2: OEM: Tow is in progress\n10/26 - fasuser3: OEM: TOW: amz-wq99wg2d4npyz8 completed 10/20/26 02:54PM\n10/26 - fasuser3: OEM: Called M & K Truck Centers - Dunmore, PA for status update on unit, no answer (after hours). Please provide an update when available.\n10/29 - fasuser0: MCS High Value Estimate Escalation Reason: Approval Requested for the estimate\n10/29 - fasuser4: https://volvopg.asist.decisiv.net/fleet/estimates/21383146\n10/29 - fasuser5: Created SalesForce Case #00035076 DO NOT SET UP RETURN TOW without Confirmation from FAS or AFP TEAM\n10/29 - fasuser6: SF #00035076 Cancelled due Unit under &#34;RESERVED&#34; status - Unit can ONLY be TOW back to Yard once it will be completed -\n10/29 - fasuser7: MCS High Value Estimate Deescalation Reason: REJECTED - Please provide photos of the unit # and any visible damage and/or repairs needed for this unit. We do understand not all repairs needed can be photographed, but any that are possible along with fault codes please provide.\n10/30 - fasuser8: 10/30: ESTIMATE – Unit 39351: Per the latest updates from M & K Truck Centers – Dunmore, PA (Volvo), Estimate V1 totaling [amount] was submitted on 10/29 and remains pending approval under ASIST Case #21383146. Proposed repairs include replacement of the frayed driver-side seat belt, fifth-wheel components, four batteries, windshield, suspension air spring, and headlight wiring repairs, along with CEL diagnostics/repairs, coolant leak inspection, fuel system service, and loose side-step repairs. Amazon Coordinator 8 requested photos of the unit and visible damage, along with fault codes. Repairs remain on hold pending authorization. Awaiting estimate approval, requested documentation, confirmation of repair start, parts availability, and updated ETC/ETR.\n11/03 - fasuser8: 11/3: HOLD – Unit 39351: Called M & K Truck Centers – Dunmore, PA (Volvo) at [phone] and spoke with Dealer Advisor 4. Dealer Advisor 4 confirmed that pictures of the unit have been uploaded to the case for review. However, due to poor phone connection, Dealer Advisor 4 was unable to hear clearly, preventing further discussion regarding repair status, outstanding work, and ETC/ETR. Will follow up with the shop to obtain an updated repair status and estimated completion date.\n11/04 - fasuser8: 11/04: ESTIMATE – Unit 39351: Per the latest ASIST case update from Dealer Advisor 2 at M&K Truck Centers – Dunmore, PA (Volvo), photos have been uploaded for customer review, and the shop is awaiting estimate approval. An earlier follow-up attempt by the Uptime Center was unsuccessful, but the dealer responded on 11/04 confirming the updated status. Awaiting approval confirmation, repair start date, parts availability, and updated ETC/ETR.\n11/04 - fasuser4: Estimate under review, dealer shared this update 11.4: &#34;Pictures were added for customer review, waiting on approval&#34;\n11/05 - fasuser8: 11/5: ESTIMATE – Unit 39351: Per the latest updates from M & K Truck Centers – Dunmore (Volvo) on 11/4, Service Manager Dealer Advisor 2 confirmed that photos were uploaded for customer review and approval is pending. Volvo Uptime Center also attempted to contact the shop but received no answer from the service department. Awaiting clarification of the repairs requiring approval, confirmation that the submitted photos have been reviewed, approval status, and updated ETC/ETR.\n11/09 - fasuser0: MCS High Value Estimate Escalation Reason: EST approval needed to proceed with repairs\n11/09 - fasuser8: 11/09: ESTIMATE – Unit 39351: Per the latest updates from M & K Truck Centers – Dunmore, PA (Volvo), Estimate V1 totaling [amount] was submitted on 10/29 and remains pending Amazon approval. On 11/09, Uptime Agent 3 confirmed the dealership is still awaiting authorization to proceed. Field Manager Amazon Coordinator 10 advised that he contacted his Amazon contacts for assistance. Awaiting estimate approval, confirmation of repair start, and updated ETC/ETR.\n11/09 - fasuser9: Approved in Decisiv\n11/11 - fasuser8: 11/11: REPAIR – Unit 39351: Per the latest updates from M & K Truck Centers – Dunmore, PA (Volvo), Estimate V1 totaling [amount] was approved by Amazon Coordinator 9 on 11/09. On 11/10, the Uptime Center notified the dealership of the approval and requested an estimated repair lead time. Awaiting confirmation that repairs have started, parts availability, and updated ETC/ETR.\n11/12 - fasuser8: 11/12: BAY – Unit 39351: Per Dealer Advisor 2 at M & K Truck Centers – Dunmore, PA, Estimate V1 totaling [amount] was approved on 11/09. The shop confirmed that Unit 39351 is awaiting completion of repairs on Unit 39582 before it can be brought into the bay to begin repairs. No estimated start date or ETC is available at this time. Follow up on Unit 39582’s repair progress and confirm when Unit 39351 will enter the bay.\n11/17 - fasuser10: OEM: Repairs will begin 11/19\n11/19 - fasuser11: NRA : The repairs will begin today 11/19 no ETC as of now\n11/23 - fasuser0: Estimate V1 ([amount]) was approved 11/09 and the dealer was notified. Per M & K Truck Centers Dunmore (Dealer Advisor 2) 11/12 and 11/16, unit 39351 was waiting for repairs on unit 39582 to finish. The dealer said repairs would begin 11/19 with no ETC. On 11/19 the dealer asked whether 39582 would be finished that day, so the repair start was not confirmed. A follow-up was sent 11/19. On 11/20 the Uptime Center called the shop and got no answer from service. No ETC has been given and the unit has been down about 34 days. Update requested, pending response.\n11/23 - fasuser8: 11/23: REPAIR – Unit 39351: Called M&K Truck Centers – Scranton Truck & Trailer Center at [phone]. The shop confirmed repairs are in progress and expects completion by Wednesday, 11/25. Awaiting confirmation of repair completion and pickup readiness.\n11/25 - fasuser8: 11/25: REPAIR – Unit 39351: During the 11/23 call, M&K Truck Centers–Dunmore confirmed repairs were in progress and expected completion on 11/25. The latest visible ASIST note also confirms repairs were underway and advises checking back Wednesday. Awaiting confirmation of repair completion and pickup readiness, or a revised ETC if work remains.\n11/27 - fasuser8: 11/27: REPAIR – Unit 39351: M&K Truck Centers–Dunmore last reported on 11/25 that repairs were in progress, with an ETR of 11/26. The Uptime Center reached out on 11/27 and reported the dealership was closed. Repair completion and pickup readiness remain unconfirmed. Volvo Action Service will follow up Monday, 11/30.",
  "asistNotes": "2026-11-29 01:09 Amazon Coordinator 0 (Amazon Bos3): Current Case — Amazon Coordinator 11 REQUEST - M & K TRUCK CENTERS - DUNMORE, PA (VOLVO) - 39351 - CHASSIS\nLAST STATUS: REPAIRS IN PROGRESS; ETR 11/26 MISSED WITH NO REASON GIVEN, PICKUP READINESS UNCONFIRMED, DEALER CLOSED 11/27, FOLLOW-UP AS OF 11/27\nNO Amazon Coordinator 11 IN 1 DAYS 20 HOURS. ETR MISSED\nNEED: REVISED ETR\nREASON: UNIT DOWN\nDOWNTIME: 40 DAYS 1 HOURS\nNOTE: ETR OF 11/26 HAS PASSED WITH NO Amazon Coordinator 11 — PLEASE CONFIRM WHETHER REPAIRS ARE COMPLETE, UNIT IS READY FOR PICKUP, OR PROVIDE A REVISED ETR IF WORK REMAINS.\n2026-11-27 22:43 Amazon Coordinator 2 (Amazon Bos3): Current Case — Hi Dealer Advisor 4, can you confirm whether repairs on unit 39351 are complete and the unit is ready for pickup? The last ETR was 11/26. If work remains, please share what’s pending and the revised ETR. Thank you.\n2026-11-27 18:40 Uptime Agent 1 (Originator: Uptime Center): Current Case — my apologies they closed today (reached out to dealer)  - VAS will follow up Monday\nthank you\n2026-11-27 18:32 Amazon Coordinator 3 (Amazon Bos3): Current Case — Good morning! Do we have any updates on ETR?\n2026-11-25 23:36 Uptime Agent 1 (Originator: Uptime Center): Current Case — per dealer\n- they are still working on unit ETR is for tomorrow the 26th\n2026-11-25 21:39 Amazon Coordinator 2 (Amazon Bos3): Current Case — Hi Dealer Advisor 4, I’m following up on unit 39351. During our 11/23 call, the shop expected repairs to be complete by 11/25. Could you confirm whether repairs are complete and the unit is ready for pickup? If work remains, please share what’s pending and the revised ETC. Thank you.\n2026-11-25 20:40 Amazon Coordinator 4 (Amazon Bos3): Current Case — We need an updated ETC on this unit. Thank you\n2026-11-23 21:45 Uptime Agent 2 (Originator: Uptime Center): Current Case — Called M & K Truck Centers - Dunmore, PA spoke with Dealer Advisor 4 advised that they are working on repairs for this unit, advised checking back in on Wednesday for more information on this unit.\n2026-11-23 14:14 Amazon Coordinator 0 (Amazon Bos3): Current Case — Following up on unit 39351 — repairs were confirmed underway on 11/19 but no ETC has been provided and our 11/20 call went unanswered. Can you confirm current repair progress and provide an estimated completion date?\n2026-11-20 19:28 Uptime Agent 3 (Originator: Uptime Center): Current Case — Called M & K Truck Centers - Dunmore, PA no answer from service following up on ETR\n2026-11-19 19:27 Amazon Coordinator 0 (Amazon Bos3): Current Case — Following up on your 11/19 note regarding unit 39351 — please confirm whether unit 39582 repairs have been completed and whether work on unit 39351 is now actively underway. Please provide an ETC for unit 39351 as soon as one is available.\n2026-11-19 16:56 Dealer Advisor 1 (MV Contract Maintenance): Current Case — Are we still looking to complete 39582 today so you can start back on this unit. Thank you\n2026-11-16 17:38 Amazon Coordinator 3 (Amazon Bos3): Current Case — Called M&K , spoke with Dealer Advisor 4, advised just updated Volvo team. Unit 39582 has a pretty lengthy repair, expected to be completed hopefully on Thursday then this unit is the next one.\n2026-11-16 16:41 Dealer Advisor 1 (MV Contract Maintenance): Current Case — Do you have an update for this unit. Thank you\n2026-11-12 15:57 Amazon Coordinator 2 (Amazon Bos3): Current Case — Good morning, Dealer Advisor 4,\nThank you for the update on Unit 39351. We understand the unit is awaiting completion of repairs on Unit 39582 before entering the bay.\nCould you please provide an update on Unit 39582’s repair progress and advise when Unit 39351 is expected to enter the bay? Also, please provide an ETC once available.\nThank you for your assistance.\n2026-11-12 13:53 Dealer Advisor 2 (M & K Truck Centers - Dunmore, PA (Volvo)): Current Case — We do not have an ETA at this time, once repairs are completed on 39582 this one will be brought in to start repairs.\n2026-11-11 21:48 Amazon Coordinator 2 (Amazon Bos3): Current Case — Good afternoon, Team,\nFollowing up on Unit 39351. Estimate V1 totaling [amount] was approved on 11/09. Could you please confirm whether repairs have started, if any parts are outstanding, and provide an updated estimated completion date (ETC)?\nThank you,\nAmazon Coordinator 2\nMCS\n2026-11-10 12:43 Uptime Agent 3 (Originator: Uptime Center): Current Case — Good Morning\nNow that the estimate has been approved, please advise the lead time for repairs\n\nThe estimate was approved by Amazon Coordinator 9 - Amazon Logistics, Inc..\nEstimate version 1, total [amount].\nView the approved estimate.\nA notification has been sent to the service location.\nCase status set to Approved.\nFollow-Up Time has been set out an hour.\n2026-11-09 16:56 Uptime Agent 3 (Originator: Uptime Center): Current Case — DEALERSHIP IS STILL WAITING ON APPROVAL PLEASE ADVISE\n\nApproval Requested for the estimate version 1. Total [amount].\nView the estimate.\nNOTE:  Approval requested.\n\nThanks,\nDealer Advisor 4 S.\nRepair status set to Pending Approval.\n2026-11-07 00:15 Dealer Advisor 2 (M & K Truck Centers - Dunmore, PA (Volvo)): Current Case — Estimate was sent on 10/29\n2026-11-04 17:56 Uptime Agent 3 (Originator: Uptime Center): Current Case — DEALER Amazon Coordinator 11\nPictures were added for customer review, waiting on approval\n2026-11-04 13:37 Dealer Advisor 2 (M & K Truck Centers - Dunmore, PA (Volvo)): Current Case — Pictures were added for customer review, waiting on appproval\n2026-11-04 13:35 Uptime Agent 4 (Originator: Uptime Center): Current Case — VAS attempt to call M&K Truck Center Dunmore PA, no answer in service dept.\n\nCould we get an update on this unit, please.\n\nThank you.\n2026-11-02 18:10 Amazon Coordinator 5 (Amazon Bos3): Current Case — Hello, can we please get an update ?\n2026-10-30 16:17 Dealer Advisor 2 (M & K Truck Centers - Dunmore, PA (Volvo)): Current Case — We will provide these items as soon as we can\n2026-10-30 16:10 Amazon Coordinator 2 (Amazon Bos3): Current Case — Hello M & K Team,\nFollowing up on Unit 39351 regarding Estimate V1 totaling [amount]. Please confirm whether the requested photos and fault codes have been provided for review. Once author",
  "offsiteFacts": {
   "v": 2,
   "at": "2026-11-29T23:13:51.479Z",
   "wr": null,
   "estimateId": "21383146",
   "wrCreatedAt": null,
   "facts": [
    {
     "id": "f_a56e1a1d",
     "kind": "dealer",
     "value": "M & K Truck Centers - Dunmore, PA (Volvo)",
     "source": "decisiv",
     "at": "2026-10-22T19:38:00.000Z",
     "author": "Dealer Advisor 2",
     "side": "dealer",
     "snippet": "from.location: M & K Truck Centers - Dunmore, PA (Volvo)",
     "raw": "M & K Truck Centers - Dunmore, PA (Volvo)",
     "via": "location"
    },
    {
     "id": "f_9042eb3a",
     "kind": "dealer",
     "value": "MV Contract Maintenance",
     "source": "decisiv",
     "at": "2026-11-16T16:41:00.000Z",
     "author": "Dealer Advisor 1",
     "side": "dealer",
     "snippet": "from.location: MV Contract Maintenance",
     "raw": "MV Contract Maintenance",
     "via": "location"
    },
    {
     "id": "f_cc28d3e7",
     "kind": "etcMention",
     "value": null,
     "source": "decisiv",
     "at": "2026-11-23T14:14:00.000Z",
     "author": "Amazon Coordinator 0",
     "side": "amazon",
     "snippet": "up on unit 39351 — repairs were confirmed underway on 11/19 but no ETC has been provided and our 11/20 call went unanswered. Can you confir",
     "raw": "ETC",
     "etcKind": "repairCompletion",
     "negated": true,
     "pos": 92
    },
    {
     "id": "f_1c5496b0",
     "kind": "etcMention",
     "value": "2026-11-25",
     "source": "decisiv",
     "at": "2026-11-25T21:39:00.000Z",
     "author": "Amazon Coordinator 2",
     "side": "amazon",
     "snippet": "During our 11/23 call, the shop expected repairs to be complete by 11/25. Could you confirm whether repairs are complete and the unit is rea",
     "raw": "11/25",
     "etcKind": "repairCompletion",
     "pos": 123
    },
    {
     "id": "f_58d53dd6",
     "kind": "etcMention",
     "value": null,
     "source": "decisiv",
     "at": "2026-11-25T21:39:00.000Z",
     "author": "Amazon Coordinator 2",
     "side": "amazon",
     "snippet": "repairs to be complete by 11/25. Could you confirm whether repairs are complete and the unit is ready for pickup? If work remains, please s",
     "raw": "repairs are complete",
     "marker": "met",
     "chain": "repairCompletion",
     "pos": 156
    },
    {
     "id": "f_d6e761bc",
     "kind": "etcMention",
     "value": "2026-11-26",
     "source": "decisiv",
     "at": "2026-11-25T23:36:00.000Z",
     "author": "Uptime Agent 1",
     "side": "oem",
     "snippet": "ent Case — per dealer - they are still working on unit ETR is for tomorrow the 26th",
     "raw": "tomorrow",
     "etcKind": "repairCompletion",
     "relative": "tomorrow",
     "pos": 70
    },
    {
     "id": "f_fc4dd2ca",
     "kind": "etcMention",
     "value": "2026-11-26",
     "source": "decisiv",
     "at": "2026-11-27T22:43:00.000Z",
     "author": "Amazon Coordinator 2",
     "side": "amazon",
     "snippet": "51 are complete and the unit is ready for pickup? The last ETR was 11/26. If work remains, please share what’s pending and the revised ETR.",
     "raw": "11/26",
     "etcKind": "repairCompletion",
     "pos": 134
    },
    {
     "id": "f_443c8012",
     "kind": "etcMention",
     "value": "2026-11-26",
     "source": "decisiv",
     "at": "2026-11-29T01:09:00.000Z",
     "author": "Amazon Coordinator 0",
     "side": "amazon",
     "snippet": "PA (VOLVO) - 39351 - CHASSIS LAST STATUS: REPAIRS IN PROGRESS; ETR 11/26 MISSED WITH NO REASON GIVEN, PICKUP READINESS UNCONFIRMED, DEALER C",
     "raw": "11/26",
     "etcKind": "repairCompletion",
     "pos": 130
    },
    {
     "id": "f_3aef4ccf",
     "kind": "etcMention",
     "value": null,
     "source": "decisiv",
     "at": "2026-11-29T01:09:00.000Z",
     "author": "Amazon Coordinator 0",
     "side": "amazon",
     "snippet": "OF 11/26 HAS PASSED WITH NO Amazon Coordinator 11 — PLEASE CONFIRM WHETHER REPAIRS ARE COMPLETE, UNIT IS READY FOR PICKUP, OR PROVIDE A REVISED ETR IF WORK",
     "raw": "REPAIRS ARE COMPLETE",
     "marker": "met",
     "chain": "repairCompletion",
     "pos": 411
    },
    {
     "id": "f_bc4e7ce4",
     "kind": "etcMention",
     "value": null,
     "source": "decisiv",
     "at": "2026-11-29T01:09:00.000Z",
     "author": "Amazon Coordinator 0",
     "side": "amazon",
     "snippet": "NO Amazon Coordinator 11 — PLEASE CONFIRM WHETHER REPAIRS ARE COMPLETE, UNIT IS READY FOR PICKUP, OR PROVIDE A REVISED ETR IF WORK REMAINS.",
     "raw": "UNIT IS READY FOR PICKUP",
     "marker": "met",
     "chain": "repairCompletion",
     "pos": 433
    },
    {
     "id": "f_ae24a69f",
     "kind": "decisivDealerId",
     "value": "AUS0014",
     "source": "decisiv",
     "at": null,
     "author": null,
     "side": "dealer",
     "snippet": "estimate.dealer.id: AUS0014",
     "via": "structured",
     "raw": "AUS0014"
    },
    {
     "id": "f_f076f5a1",
     "kind": "dealer",
     "value": "M & K Truck Centers - Dunmore, PA (Volvo)",
     "source": "decisiv",
     "at": null,
     "author": null,
     "side": "dealer",
     "snippet": "estimate.dealer.name: M & K Truck Centers - Dunmore, PA (Volvo)",
     "via": "structured",
     "raw": "M & K Truck Centers - Dunmore, PA (Volvo)"
    }
   ],
   "events": [
    {
     "at": "2026-10-20T14:35:00.000Z",
     "author": "Uptime Agent 5",
     "side": "oem",
     "role": null,
     "internal": false,
     "via": "system"
    },
    {
     "at": "2026-10-20T20:38:00.000Z",
     "author": "Uptime Agent 6",
     "side": "oem",
     "role": null,
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-10-22T19:36:00.000Z",
     "author": "Uptime Agent 1",
     "side": "oem",
     "role": "service_advisor",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-10-22T19:38:00.000Z",
     "author": "Dealer Advisor 2",
     "side": "dealer",
     "role": "service_manager",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-10-23T13:18:00.000Z",
     "author": "Dealer Advisor 3",
     "side": "dealer",
     "role": "service_advisor",
     "internal": false,
     "via": "system"
    },
    {
     "at": "2026-10-26T23:00:00.000Z",
     "author": "Amazon Coordinator 6",
     "side": "amazon",
     "role": "fleet_support",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-10-26T23:53:00.000Z",
     "author": "Uptime Agent 2",
     "side": "oem",
     "role": null,
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-10-28T13:31:00.000Z",
     "author": "Uptime Agent 3",
     "side": "oem",
     "role": "customer_service_representative",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-10-29T10:46:00.000Z",
     "author": "Dealer Advisor 3",
     "side": "dealer",
     "role": "service_advisor",
     "internal": false,
     "via": "system"
    },
    {
     "at": "2026-10-29T17:54:00.000Z",
     "author": "Amazon Coordinator 7",
     "side": "amazon",
     "role": "fleet_support",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-10-30T00:36:00.000Z",
     "author": "Amazon Coordinator 8",
     "side": "amazon",
     "role": "fleet_support",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-10-30T16:10:00.000Z",
     "author": "Amazon Coordinator 2",
     "side": "amazon",
     "role": "fleet_support",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-10-30T16:17:00.000Z",
     "author": "Dealer Advisor 2",
     "side": "dealer",
     "role": "service_manager",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-02T18:10:00.000Z",
     "author": "Amazon Coordinator 5",
     "side": "amazon",
     "role": null,
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-04T13:35:00.000Z",
     "author": "Uptime Agent 4",
     "side": "oem",
     "role": null,
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-04T13:37:00.000Z",
     "author": "Dealer Advisor 2",
     "side": "dealer",
     "role": "service_manager",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-04T17:56:00.000Z",
     "author": "Uptime Agent 3",
     "side": "oem",
     "role": "customer_service_representative",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-07T00:15:00.000Z",
     "author": "Dealer Advisor 2",
     "side": "dealer",
     "role": "service_manager",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-09T16:56:00.000Z",
     "author": "Uptime Agent 3",
     "side": "oem",
     "role": "customer_service_representative",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-09T22:57:00.000Z",
     "author": "Amazon Coordinator 9",
     "side": "amazon",
     "role": "fleet_maintenance_manager",
     "internal": true,
     "via": "system"
    },
    {
     "at": "2026-11-10T12:43:00.000Z",
     "author": "Uptime Agent 3",
     "side": "oem",
     "role": "customer_service_representative",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-11T21:48:00.000Z",
     "author": "Amazon Coordinator 2",
     "side": "amazon",
     "role": "fleet_support",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-12T13:53:00.000Z",
     "author": "Dealer Advisor 2",
     "side": "dealer",
     "role": "service_manager",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-12T15:57:00.000Z",
     "author": "Amazon Coordinator 2",
     "side": "amazon",
     "role": "fleet_support",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-16T16:41:00.000Z",
     "author": "Dealer Advisor 1",
     "side": "dealer",
     "role": "fleet_manager",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-16T17:38:00.000Z",
     "author": "Amazon Coordinator 3",
     "side": "amazon",
     "role": "fleet_support",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-19T16:56:00.000Z",
     "author": "Dealer Advisor 1",
     "side": "dealer",
     "role": "fleet_manager",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-19T19:27:00.000Z",
     "author": "Amazon Coordinator 0",
     "side": "amazon",
     "role": null,
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-20T19:28:00.000Z",
     "author": "Uptime Agent 3",
     "side": "oem",
     "role": "customer_service_representative",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-23T14:14:00.000Z",
     "author": "Amazon Coordinator 0",
     "side": "amazon",
     "role": null,
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-23T21:45:00.000Z",
     "author": "Uptime Agent 2",
     "side": "oem",
     "role": null,
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-25T20:40:00.000Z",
     "author": "Amazon Coordinator 4",
     "side": "amazon",
     "role": "other",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-25T21:39:00.000Z",
     "author": "Amazon Coordinator 2",
     "side": "amazon",
     "role": "fleet_support",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-25T23:36:00.000Z",
     "author": "Uptime Agent 1",
     "side": "oem",
     "role": "service_advisor",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-27T18:32:00.000Z",
     "author": "Amazon Coordinator 3",
     "side": "amazon",
     "role": "fleet_support",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-27T18:40:00.000Z",
     "author": "Uptime Agent 1",
     "side": "oem",
     "role": "service_advisor",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-27T22:43:00.000Z",
     "author": "Amazon Coordinator 2",
     "side": "amazon",
     "role": "fleet_support",
     "internal": false,
     "via": "note"
    },
    {
     "at": "2026-11-29T01:09:00.000Z",
     "author": "Amazon Coordinator 0",
     "side": "amazon",
     "role": null,
     "internal": false,
     "via": "note"
    }
   ],
   "dealer": {
    "id": "AUS0014",
    "name": "M & K Truck Centers - Dunmore, PA (Volvo)"
   },
   "partial": false
  },
  "relayFacts": {
   "v": 2,
   "at": "2026-11-30T01:14:08.889Z",
   "wr": "3064d59e-65d7-471c-8fce-ce87bc947a31",
   "estimateId": null,
   "wrCreatedAt": "2026-10-20T00:04:55.241Z",
   "facts": [
    {
     "id": "f_cc3f3c58",
     "kind": "altId",
     "value": "amz-apetppea9qsceb",
     "source": "relay",
     "at": null,
     "author": null,
     "side": "system",
     "snippet": "alternateUniqueId: amz-apetppea9qsceb",
     "via": "structured",
     "raw": "amz-apetppea9qsceb"
    },
    {
     "id": "f_5ff571d5",
     "kind": "tow",
     "value": "amz-wq99wg2d4npyz8",
     "source": "relaygarage/fas",
     "at": "2026-10-26T22:56:17.127Z",
     "author": "fasuser3",
     "side": "amazon",
     "snippet": "OEM: TOW: amz-wq99wg2d4npyz8 completed 10/20/26 02:54PM",
     "raw": "amz-wq99wg2d4npyz8"
    },
    {
     "id": "f_9dfd24f6",
     "kind": "callAttempt",
     "value": "no-answer",
     "source": "relaygarage/fas",
     "at": "2026-10-26T23:02:28.575Z",
     "author": "fasuser3",
     "side": "amazon",
     "snippet": "OEM: Called M & K Truck Centers - Dunmore, PA for status update on unit, no answer (after hours). Please provide an update when available.",
     "raw": "Called",
     "outcome": "no-answer"
    },
    {
     "id": "f_2fc7a03c",
     "kind": "case",
     "value": "00035076",
     "source": "relaygarage/fas",
     "at": "2026-10-29T17:54:27.017Z",
     "author": "fasuser5",
     "side": "amazon",
     "snippet": "Created SalesForce Case #00035076 DO NOT SET UP RETURN TOW without Confirmation from FAS or AFP TEAM",
     "raw": "00035076",
     "ns": "salesforce"
    },
    {
     "id": "f_a5d27d3f",
     "kind": "case",
     "value": "00035076",
     "source": "relaygarage/fas",
     "at": "2026-10-29T23:45:46.817Z",
     "author": "fasuser6",
     "side": "amazon",
     "snippet": "SF #00035076 Cancelled due Unit under &#34;RESERVED&#34; status - Unit can ONLY be TOW back to Yard once it will be completed -",
     "raw": "00035076",
     "ns": "salesforce"
    },
    {
     "id": "f_317fb506",
     "kind": "case",
     "value": "21383146",
     "source": "relaygarage/fas",
     "at": "2026-10-30T16:10:59.715Z",
     "author": "fasuser8",
     "side": "amazon",
     "snippet": "7 was submitted on 10/29 and remains pending approval under ASIST Case #21383146. Proposed repairs include replacement of the frayed driver-",
     "raw": "21383146",
     "ns": "decisivCase"
    },
    {
     "id": "f_c8eea775",
     "kind": "dealer",
     "value": "M & K Truck Centers – Dunmore, PA",
     "source": "relaygarage/fas",
     "at": "2026-11-03T18:39:31.880Z",
     "author": "fasuser8",
     "side": "amazon",
     "snippet": "11/3: HOLD – Unit 39351: Called M & K Truck Centers – Dunmore, PA (Volvo) at [phone] and spoke with Dealer Advisor 4. Dealer Advisor 4 confirmed that picture",
     "raw": "M & K Truck Centers – Dunmore, PA",
     "via": "fas",
     "oem": "Volvo"
    },
    {
     "id": "f_54405f37",
     "kind": "etcMention",
     "value": null,
     "source": "relaygarage/fas",
     "at": "2026-11-19T15:10:52.092Z",
     "author": "fasuser11",
     "side": "amazon",
     "snippet": "NRA : The repairs will begin today 11/19 no ETC as of now",
     "raw": "ETC",
     "etcKind": "repairCompletion",
     "negated": true,
     "pos": 44
    },
    {
     "id": "f_35b813d5",
     "kind": "etcMention",
     "value": null,
     "source": "relaygarage/fas",
     "at": "2026-11-23T14:14:18.709Z",
     "author": "fasuser0",
     "side": "amazon",
     "snippet": "39582 to finish. The dealer said repairs would begin 11/19 with no ETC. On 11/19 the dealer asked whether 39582 would be finished that day,",
     "raw": "ETC",
     "etcKind": "repairCompletion",
     "negated": true,
     "pos": 244
    },
    {
     "id": "f_a864d2fa",
     "kind": "callAttempt",
     "value": "no-answer",
     "source": "relaygarage/fas",
     "at": "2026-11-23T14:14:18.709Z",
     "author": "fasuser0",
     "side": "amazon",
     "snippet": "confirmed. A follow-up was sent 11/19. On 11/20 the Uptime Center called the shop and got no answer from service. No ETC has been given and",
     "raw": "called",
     "outcome": "no-answer"
    },
    {
     "id": "f_4db6a7c6",
     "kind": "etcMention",
     "value": "2026-11-25",
     "source": "relaygarage/fas",
     "at": "2026-11-25T21:39:54.830Z",
     "author": "fasuser8",
     "side": "amazon",
     "snippet": "more confirmed repairs were in progress and expected completion on 11/25. The latest visible ASIST note also confirms repairs were underway",
     "raw": "11/25",
     "etcKind": "repairCompletion",
     "pos": 139
    },
    {
     "id": "f_aacddd15",
     "kind": "etcMention",
     "value": "2026-11-26",
     "source": "relaygarage/fas",
     "at": "2026-11-27T22:41:47.310Z",
     "author": "fasuser8",
     "side": "amazon",
     "snippet": "st reported on 11/25 that repairs were in progress, with an ETR of 11/26. The Uptime Center reached out on 11/27 and reported the dealership",
     "raw": "11/26",
     "etcKind": "repairCompletion",
     "pos": 123
    }
   ],
   "events": [
    {
     "at": "2026-10-20T00:04:54.000Z",
     "author": "Z",
     "side": "unknown",
     "role": null,
     "internal": false,
     "via": "comment"
    },
    {
     "at": "2026-10-20T00:04:59.271Z",
     "author": "RelayGarage",
     "side": "system",
     "role": null,
     "internal": false,
     "via": "comment"
    },
    {
     "at": "2026-10-20T00:19:23.213Z",
     "author": "fasuser0",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-10-20T00:42:12.313Z",
     "author": "fasuser0",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-10-20T14:11:44.304Z",
     "author": "fasuser2",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-10-26T22:56:17.127Z",
     "author": "fasuser3",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-10-26T23:02:28.575Z",
     "author": "fasuser3",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-10-29T13:58:36.897Z",
     "author": "fasuser0",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-10-29T17:01:59.372Z",
     "author": "fasuser4",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-10-29T17:54:27.017Z",
     "author": "fasuser5",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-10-29T23:45:46.817Z",
     "author": "fasuser6",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-10-30T00:36:38.979Z",
     "author": "fasuser7",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-10-30T16:10:59.715Z",
     "author": "fasuser8",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-11-03T18:39:31.880Z",
     "author": "fasuser8",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-11-04T16:44:51.858Z",
     "author": "fasuser8",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-11-04T18:55:48.219Z",
     "author": "fasuser4",
     "side": "amazon",
     "role": null,
     "internal": false,
     "via": "comment"
    },
    {
     "at": "2026-11-05T16:33:27.139Z",
     "author": "fasuser8",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-11-09T19:06:34.005Z",
     "author": "fasuser0",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-11-09T20:45:57.045Z",
     "author": "fasuser8",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-11-09T22:58:14.409Z",
     "author": "fasuser9",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-11-11T21:48:24.530Z",
     "author": "fasuser8",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-11-12T15:58:01.266Z",
     "author": "fasuser8",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-11-17T16:52:34.766Z",
     "author": "fasuser10",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-11-19T15:10:52.092Z",
     "author": "fasuser11",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-11-23T14:14:18.709Z",
     "author": "fasuser0",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-11-23T18:03:40.953Z",
     "author": "fasuser8",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-11-25T21:39:54.830Z",
     "author": "fasuser8",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    },
    {
     "at": "2026-11-27T22:41:47.310Z",
     "author": "fasuser8",
     "side": "amazon",
     "role": null,
     "internal": true,
     "via": "comment"
    }
   ],
   "dealer": null,
   "partial": false,
   "wrCreatedBy": "fasuser0",
   "wrNeedBy": "2026-10-21T00:04:55.235Z",
   "wrAltId": "amz-apetppea9qsceb",
   "historyTrend": {
    "v": 1,
    "n": 5,
    "firstAt": "2026-10-20T00:04:55.241Z",
    "lastAt": "2026-11-09T22:58:17.680Z",
    "createOnly": false,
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
       "at": "2026-10-20T00:04:55.241Z",
       "by": "fasuser0",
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
      "enteredAt": "2026-10-20T00:04:55.241Z",
      "leftAt": null,
      "ms": 3546553648
     }
    ]
   }
  },
  "_secondaryWRs": [],
  "repairTimeline": "10/19 - Work order created with Volvo (ASIST) for dealer inspection and repair of multiple deficiencies: frayed driver-side seatbelt, excessive fifth wheel saddle play, worn right rear outer tire, unsecured lower side step, weak batteries, windshield damage, and loose driver-side door panel. Tow from AVP40 to the dealer requested.\n10/20 - Tow in progress; tow amz-wq99wg2d4npyz8 completed 10/20.\n10/21-10/25 - [no update logged]\n10/26 - Coordinator contacted the dealer for status; no answer (after hours). Update pending.\n10/27-10/28 - [no update logged]\n10/29 - Dealer estimate V1 submitted under ASIST case 21383146; high-value approval escalated, then rejected pending photos of the unit, visible damage, and fault codes. SF case 00035076 opened for return tow and cancelled because the unit is in reserved status; it can only be towed back to the yard once repairs are complete.\n10/29 Approval: Approval asked for for estimate version 1, total [amount] (per Uptime Center email 10/29) [em:1cb08bdb]\n10/29 Repair stage: Repair status set to Pending Approval / Hold (auth) (per Uptime Center email 10/29) [em:437c33d6]\n10/29 Blocker: Repair on hold awaiting authorization of estimate (per Uptime Center email 10/29) [em:c026c519]\n10/30 - Estimate scope: seat belt, fifth-wheel components, four batteries, windshield, suspension air spring, headlight wiring, CEL diagnostics, coolant leak inspection, fuel system service, and loose side-step repairs. Repairs on hold pending authorization.\n10/31-11/01 - [no update logged]\n11/03 - Coordinator contacted the dealer; photos confirmed uploaded to the case. Poor phone connection prevented discussion of status and ETC. Follow-up planned.\n11/04 - Dealer confirmed photos were uploaded for review and the estimate awaits approval. An earlier Uptime Center follow-up attempt was unsuccessful.\n11/05 - Estimate approval still pending. Uptime Center received no answer from the dealer service department.\n11/07-11/08 - [no update logged]\n11/09 - Approval re-escalated; dealer confirmed it was still awaiting authorization. Estimate V1 approved in Decisiv.\n11/10 - Uptime Center notified the dealer of the approval and requested the repair lead time.\n11/11 - Awaiting confirmation of repair start, parts availability, and ETC.\n11/12 - Dealer advised the unit must wait for repairs on unit 39582 to finish before entering the bay. No start date or ETC available.\n11/13-11/15 - [no update logged]\n11/16 - Dealer advised unit 39582 has a lengthy repair.\n11/17 - Repairs reported to begin 11/19.\n11/19 - Repairs reported to begin 11/19 with no ETC. The dealer asked whether unit 39582 would finish that day, so the repair start was not confirmed. Follow-up requested; pending response.\n11/20 - Uptime Center called the dealer; no answer from service.\n11/21-11/22 - [no update logged]\n11/23 - Dealer confirmed repairs in progress, with completion expected 11/25. No formal ETC provided.\n11/25 - Dealer reported repairs still in progress, with ETR 11/26. Updated ETC requested.\n11/26 - [no update logged]\n11/27 - Dealer found closed. Completion confirmation, pickup readiness, or a revised ETR requested. The ETR of 11/26 passed with no update and no reason given. Volvo Action Service to follow up 11/30.\n11/29 - Repairs in progress. No ETC is on record. ETR 11/26 was missed with no reason given. Completion and pickup readiness are unconfirmed, and a revised ETR is requested. Unit down 40 days. Dealer calls have gone unanswered (11/20, and the dealer was closed 11/27)."
 },
 "notesStore": {
  "timeline": "10/19 - Work order created with Volvo (ASIST) for dealer inspection and repair of multiple deficiencies: frayed driver-side seatbelt, excessive fifth wheel saddle play, worn right rear outer tire, unsecured lower side step, weak batteries, windshield damage, and loose driver-side door panel. Tow from AVP40 to the dealer requested.\n10/20 - Tow in progress; tow amz-wq99wg2d4npyz8 completed 10/20.\n10/21-10/25 - [no update logged]\n10/26 - Coordinator contacted the dealer for status; no answer (after hours). Update pending.\n10/27-10/28 - [no update logged]\n10/29 - Dealer estimate V1 submitted under ASIST case 21383146; high-value approval escalated, then rejected pending photos of the unit, visible damage, and fault codes. SF case 00035076 opened for return tow and cancelled because the unit is in reserved status; it can only be towed back to the yard once repairs are complete.\n10/29 Approval: Approval asked for for estimate version 1, total [amount] (per Uptime Center email 10/29) [em:1cb08bdb]\n10/29 Repair stage: Repair status set to Pending Approval / Hold (auth) (per Uptime Center email 10/29) [em:437c33d6]\n10/29 Blocker: Repair on hold awaiting authorization of estimate (per Uptime Center email 10/29) [em:c026c519]\n10/30 - Estimate scope: seat belt, fifth-wheel components, four batteries, windshield, suspension air spring, headlight wiring, CEL diagnostics, coolant leak inspection, fuel system service, and loose side-step repairs. Repairs on hold pending authorization.\n10/31-11/01 - [no update logged]\n11/03 - Coordinator contacted the dealer; photos confirmed uploaded to the case. Poor phone connection prevented discussion of status and ETC. Follow-up planned.\n11/04 - Dealer confirmed photos were uploaded for review and the estimate awaits approval. An earlier Uptime Center follow-up attempt was unsuccessful.\n11/05 - Estimate approval still pending. Uptime Center received no answer from the dealer service department.\n11/07-11/08 - [no update logged]\n11/09 - Approval re-escalated; dealer confirmed it was still awaiting authorization. Estimate V1 approved in Decisiv.\n11/10 - Uptime Center notified the dealer of the approval and requested the repair lead time.\n11/11 - Awaiting confirmation of repair start, parts availability, and ETC.\n11/12 - Dealer advised the unit must wait for repairs on unit 39582 to finish before entering the bay. No start date or ETC available.\n11/13-11/15 - [no update logged]\n11/16 - Dealer advised unit 39582 has a lengthy repair.\n11/17 - Repairs reported to begin 11/19.\n11/19 - Repairs reported to begin 11/19 with no ETC. The dealer asked whether unit 39582 would finish that day, so the repair start was not confirmed. Follow-up requested; pending response.\n11/20 - Uptime Center called the dealer; no answer from service.\n11/21-11/22 - [no update logged]\n11/23 - Dealer confirmed repairs in progress, with completion expected 11/25. No formal ETC provided.\n11/25 - Dealer reported repairs still in progress, with ETR 11/26. Updated ETC requested.\n11/26 - [no update logged]\n11/27 - Dealer found closed. Completion confirmation, pickup readiness, or a revised ETR requested. The ETR of 11/26 passed with no update and no reason given. Volvo Action Service to follow up 11/30.\n11/29 - Repairs in progress. No ETC is on record. ETR 11/26 was missed with no reason given. Completion and pickup readiness are unconfirmed, and a revised ETR is requested. Unit down 40 days. Dealer calls have gone unanswered (11/20, and the dealer was closed 11/27).",
  "repairStatus": "Repair in progress",
  "issueSummary": "Multiple deficiencies on the chassis: frayed seatbelt, excessive fifth wheel saddle play, worn tire, loose side step, weak batteries, and damaged",
  "primaryComponent": "CHASSIS",
  "manualEntries": [
   "10/29 Approval: Approval asked for for estimate version 1, total [amount] (per Uptime Center email 10/29) [em:1cb08bdb]",
   "10/29 Repair stage: Repair status set to Pending Approval / Hold (auth) (per Uptime Center email 10/29) [em:437c33d6]",
   "10/29 Blocker: Repair on hold awaiting authorization of estimate (per Uptime Center email 10/29) [em:c026c519]"
  ],
  "hiddenEntries": [],
  "timelineArchive": [
   {
    "timeline": "06/11 - Work order created. Unit towed to M&K Dunmore (ASIST case 20943802) for diagnosis. Tire repair (nail) identified as secondary item; Goodyear authorized to perform tire repair on-site.\n06/12-06/13 - [no update logged]\n06/14 - Tow confirmed complete. Unit checked in at M&K Dunmore. Dealer closed weekends; follow-up scheduled for 06/15.\n06/15 - Unit written up at M&K Dunmore. Estimated shop entry Tuesday or Wednesday. Goodyear tire repair confirmed authorized for on-site completion.\n06/16 - Goodyear tire repair completed on-site. Nail removed; tire inspected — no leaks confirmed.\n06/17-06/22 - [no update logged]\n06/23 - Contacted M&K Dunmore; unit currently under diagnosis. Estimate expected 06/24.\n06/24-06/25 - [no update logged]\n06/26 - Dealer update: no ETR available yet. Estimate in progress; will submit when complete.\n06/27-07/01 - [no update logged]\n07/02 - Estimate V1 approved. Scope: R360 reconditioning — oil filter housing, shocks, pinion and wheel seals, hood latches, bumper, mud flaps. Core charge removal requested from dealer.\n07/03-07/08 - [no update logged]\n07/09 - Contacted M&K Dunmore; parts expected to arrive same day. Repairs expected to begin following week.\n07/10-07/14 - [no update logged]\n07/15 - Dealer update: unit anticipated to enter shop for mechanical repairs.\n07/16 - Contacted M&K Dunmore; repairs confirmed to begin Tuesday 07/21.\n07/17-07/22 - [no update logged]\n07/23 - Dealer update: technician availability pending; repairs delayed.\n07/24 - Unit confirmed in bay. ETR updated to 07/29.\n07/25-07/28 - [no update logged]\n07/29 - Contacted M&K Dunmore; repairs still in progress. Hood latches and seals remaining. Dealer estimates completion same day or following day.\n07/30 - [no update logged]\n07/31 - Dealer update: ETR revised to mid-week of 08/05.\n08/01-08/04 - [no update logged]\n08/05 - Dealer confirmed technician still has repairs remaining but is off for the rest of the week. ETR moved one week.\n08/06-08/11 - [no update logged]\n08/12 - Contacted M&K Dunmore; technician not yet in. Dealer to provide update same morning.\n08/13 - Contacted M&K Dunmore; dealer short-staffed due to technician vacations. Technician expected back on unit by end of week.\n08/14 - Contacted M&K Dunmore; technician confirmed actively working on unit.\n08/15 - Contacted M&K Dunmore; technician confirmed actively working on unit. Follow-up to resume next business day.\n08/16 - [no update logged]\n08/17 - Attempted to contact M&K Dunmore after hours; shop closed. Follow-up scheduled for 08/18.\n08/18 - Contacted M&K Dunmore; unit confirmed in shop undergoing repairs. ETR confirmed Thursday 08/21.\n08/19 - [no update logged]\n08/20 - Estimate V2 submitted for approval. Additional scope identified: EGR cooler replacement (coolant contamination), DPF removal, cleaning and reinstall, alignment (tie rod repair). Estimate V2 approved. Scope confirmed: oil filter housing, EGR cooler, shocks, air springs, tie rod, DPF service, pinion and wheel seals, hood latches, bumper paint, alignment. Core charge credit requested on final invoice.\n08/21 - Contacted M&K Dunmore; dealer advises follow-up 08/27 for updated repair status.\n08/22-08/24 - [no update logged]\n08/25 - Contacted M&K Dunmore; follow-up confirmed for 08/27 per dealer request.\n08/26 - [no update logged]\n08/27 - Contacted M&K Dunmore; filter arrived. Unit undergoing reassembly. ECD confirmed 08/31.\n08/28-08/30 - [no update logged]\n08/31 - Attempted to contact M&K Dunmore; shop unavailable. Prior confirmed status: filter received, unit in reassembly, ECD 08/31. Follow-up submitted requesting completion confirmation and pickup readiness. Requested confirmation of completion no later than 09/02.\n09/01 - [no update logged]\n09/02 - Contacted M&K Dunmore; technician actively working on unit. Repairs expected complete by EOD 09/02. Dealer to update case upon completion. Monitoring for pickup readiness confirmation.\n09/03 - [no update logged]\n09/04 - Attempted to contact M&K Dunmore three times; no answer. Prior status: technician actively working, completion expected EOD 09/02. No subsequent completion confirmation received. Follow-up pending.\n09/05-09/06 - [no update logged]\n09/07 - Follow-up submitted to M&K Dunmore requesting current repair status, remaining scope, updated ETR, and pickup readiness confirmation. Prior ETR of 09/02 passed without completion update. Aftertreatment repairs confirmed in progress; tie rod and alignment identified as remaining items. Pending dealer response.\n09/08 - Contacted M&K Dunmore; halo parts expected to arrive 09/09 evening.\n09/09 - M&K Dunmore confirmed repairs complete. Unit ready for pickup. Return tow arranged and accepted; ETA approximately 3 hours. Monitoring tow completion and return-to-site confirmation.",
    "closedAt": "2026-10-14T17:17:35.247Z"
   }
  ],
  "_repairDoneNotifDate": "2026-11-29"
 },
 "decisivCase": {
  "estimateId": "21383146",
  "url": "https://volvopg.asist.decisiv.net/fleet/estimates/21383146",
  "host": "volvopg.asist.decisiv.net",
  "vendorKind": "volvo",
  "fleetStatus": "Approved",
  "repairStatus": "Waiting",
  "stage": "repair",
  "stageStatus": "Waiting",
  "stageSince": "2026-11-10T07:35:18-05:00",
  "etr": "2026-10-26T04:00:00.000Z",
  "etrText": "10/26/2026",
  "createdAt": "2026-10-20T04:00:00.000Z",
  "checkedInAt": "2026-10-23T04:00:00.000Z",
  "followUpAt": null,
  "updatedAt": "2026-11-10T12:35:18.000Z",
  "roNumber": "30933SP",
  "dealerName": "M & K Truck Centers - Dunmore, PA (Volvo)",
  "dealerShortName": "M & K Truck Centers",
  "dealerCity": "Dunmore",
  "dealerState": "PA",
  "unit": "39351",
  "scrapedAt": "2026-11-29T21:45:11.302Z",
  "ok": true,
  "error": null
 },
 "apCase": [
  {
   "case_id": "ap_cbc503955c403670",
   "unit_id": "39351",
   "state": "RECOMMENDATION_READY",
   "wo_ids_json": "{\"primary\":\"3064d59e-65d7-471c-8fce-ce87bc947a31\",\"secondary\":[]}",
   "down_since": 1792454777154,
   "days_down": 41.045710416666665,
   "repair_phase": "in_repair",
   "episode_key": "39351:2026-10-19",
   "episode_opened_at": 1792454780865,
   "prior_case_id": null,
   "created_at": 1795569342656,
   "updated_at": 1796001126534
  }
 ],
 "ledger": [
  {
   "ledger_id": "fl_66c55427668b4190",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:39351:1792455563213:8078b7da",
   "at": 1792455563213,
   "updated_at": 1795983772012
  },
  {
   "ledger_id": "fl_be6c397391c0b7c3",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:39351:1792456932313:1d1b373c",
   "at": 1792456932313,
   "updated_at": 1795983772012
  },
  {
   "ledger_id": "fl_2e5e3ca5c27e4edb",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:39351:1792505504304:086753ca",
   "at": 1792505504304,
   "updated_at": 1795983772012
  },
  {
   "ledger_id": "fl_a569f5bbe5c10432",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:39351:1793055377127:87fe0674",
   "at": 1793055377127,
   "updated_at": 1795983772012
  },
  {
   "ledger_id": "fl_3e67fcef2e5d4f18",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:39351:1793055748575:ab3cc1ab",
   "at": 1793055748575,
   "updated_at": 1795983772012
  },
  {
   "ledger_id": "fl_5c23d420e9ad0f1a",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:39351:1793282316897:9a7b95f9",
   "at": 1793282316897,
   "updated_at": 1795983772012
  },
  {
   "ledger_id": "fl_c658f1f2369922ef",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:39351:1793293319372:3d270b90",
   "at": 1793293319372,
   "updated_at": 1795983772012
  },
  {
   "ledger_id": "fl_db18970674adcc81",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:39351:1793296467017:c6876841",
   "at": 1793296467017,
   "updated_at": 1795983772012
  },
  {
   "ledger_id": "fl_c6cb10c91b2d8fb4",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:39351:1793317546817:288a8e77",
   "at": 1793317546817,
   "updated_at": 1795983772012
  },
  {
   "ledger_id": "fl_467d40b196300a40",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:39351:1793320598979:ec026177",
   "at": 1793320598979,
   "updated_at": 1795983772012
  },
  {
   "ledger_id": "fl_3e9f62c406139a6f",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "decisiv",
   "what": "asks",
   "fp": "da39a3ee5e6b4b0d3255bfef95601890afd80709",
   "keys_json": "[]",
   "facts_json": null,
   "status": "sent",
   "source": "thread",
   "source_ref": "note:39351:1793376600000:59d4ddb3",
   "at": 1793376600000,
   "updated_at": 1795983772012
  },
  {
   "ledger_id": "fl_bdd6d86ce1d5f144",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:39351:1793376659715:5035b5b4",
   "at": 1793376659715,
   "updated_at": 1795983772012
  },
  {
   "ledger_id": "fl_c3af0496039fb7bf",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "decisiv",
   "what": "asks",
   "fp": "58107338d3cac037d4081de2e75de7614bbff99d",
   "keys_json": "[\"CURRENT_STATUS\"]",
   "facts_json": null,
   "status": "sent",
   "source": "thread",
   "source_ref": "note:39351:1793643000000:28350716",
   "at": 1793643000000,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_3d0ceac6fe8abd41",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:39351:1793731171880:0696a6d5",
   "at": 1793731171880,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_e399800b6ade6884",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:39351:1793810691858:9e9563c1",
   "at": 1793810691858,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_75e99170fda15c9f",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:39351:1793818548219:d78a482e",
   "at": 1793818548219,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_edae2231b00ecd46",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:39351:1793896407139:e08c7348",
   "at": 1793896407139,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_7e267e1c31b96e57",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:39351:1794251194005:7ad9b4f0",
   "at": 1794251194005,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_93140211ea08923b",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:39351:1794257157045:3fb651be",
   "at": 1794257157045,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_4f6edbefe642014b",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:39351:1794265094409:87557c48",
   "at": 1794265094409,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_81563725b15cd5a3",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "decisiv",
   "what": "asks",
   "fp": "32dd64d134e4f43d4d663f8071b8ee4254105bc8",
   "keys_json": "[\"ETR\"]",
   "facts_json": null,
   "status": "sent",
   "source": "thread",
   "source_ref": "note:39351:1794433680000:706d5c73",
   "at": 1794433680000,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_81e65b9602979e0b",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:39351:1794433704530:661df150",
   "at": 1794433704530,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_6fa3771bc81e4d28",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "decisiv",
   "what": "asks",
   "fp": "896ba894bdd3f0fd5dbdd7c56103f0162f931802",
   "keys_json": "[\"ETR\",\"CURRENT_STATUS\"]",
   "facts_json": null,
   "status": "sent",
   "source": "thread",
   "source_ref": "note:39351:1794499020000:485481fc",
   "at": 1794499020000,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_c900954e4759a8cf",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:39351:1794499081266:7bc89f1a",
   "at": 1794499081266,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_7e47081e345e6880",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "decisiv",
   "what": "asks",
   "fp": "da39a3ee5e6b4b0d3255bfef95601890afd80709",
   "keys_json": "[]",
   "facts_json": null,
   "status": "sent",
   "source": "thread",
   "source_ref": "note:39351:1794850680000:059d2e51",
   "at": 1794850680000,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_becae3c7e479beab",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:39351:1794934354766:77492fd3",
   "at": 1794934354766,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_3b1c660f6867d63f",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:39351:1795101052092:b07a3a0e",
   "at": 1795101052092,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_60c1604a965ed650",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "decisiv",
   "what": "asks",
   "fp": "32dd64d134e4f43d4d663f8071b8ee4254105bc8",
   "keys_json": "[\"ETR\"]",
   "facts_json": null,
   "status": "sent",
   "source": "thread",
   "source_ref": "note:39351:1795116420000:6c7456e7",
   "at": 1795116420000,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_383f2c206850a69d",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "decisiv",
   "what": "asks",
   "fp": "896ba894bdd3f0fd5dbdd7c56103f0162f931802",
   "keys_json": "[\"ETR\",\"CURRENT_STATUS\"]",
   "facts_json": null,
   "status": "sent",
   "source": "thread",
   "source_ref": "note:39351:1795443240000:4b1365e0",
   "at": 1795443240000,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_e86f3971939bcbe8",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:39351:1795443258709:3d053d91",
   "at": 1795443258709,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_0c490c985361e39c",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "relay",
   "what": "facts",
   "fp": "5fa1834eea5472eead6ef62efa0b62fde42225e8",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":null,\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:39351:1795457020953:143b78e2",
   "at": 1795457020953,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_19a537f9b5ac18b3",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "decisiv",
   "what": "asks",
   "fp": "32dd64d134e4f43d4d663f8071b8ee4254105bc8",
   "keys_json": "[\"ETR\"]",
   "facts_json": null,
   "status": "sent",
   "source": "thread",
   "source_ref": "note:39351:1795639200000:1719f99b",
   "at": 1795639200000,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_66fee907c5c95919",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "decisiv",
   "what": "asks",
   "fp": "32dd64d134e4f43d4d663f8071b8ee4254105bc8",
   "keys_json": "[\"ETR\"]",
   "facts_json": null,
   "status": "sent",
   "source": "thread",
   "source_ref": "note:39351:1795642740000:ea0ab46b",
   "at": 1795642740000,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_ef00ae137c787a40",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "relay",
   "what": "facts",
   "fp": "0b4452e111ddb1d2f2e741afdd9615147374615c",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":\"2026-11-25\",\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:39351:1795642794830:4239d83a",
   "at": 1795642794830,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_f9eaf9d662a12a11",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "decisiv",
   "what": "asks",
   "fp": "32dd64d134e4f43d4d663f8071b8ee4254105bc8",
   "keys_json": "[\"ETR\"]",
   "facts_json": null,
   "status": "sent",
   "source": "thread",
   "source_ref": "note:39351:1795804320000:e6391836",
   "at": 1795804320000,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_d45538ef7f251d71",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "relay",
   "what": "facts",
   "fp": "1466258fd60a677464b40acf4d4c13299e8c7457",
   "keys_json": null,
   "facts_json": "{\"stage\":null,\"etr\":\"2026-11-26\",\"partsStatus\":null}",
   "status": "sent",
   "source": "thread",
   "source_ref": "comment:39351:1795819307310:62630880",
   "at": 1795819307310,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_fba0a349c96112f8",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "decisiv",
   "what": "asks",
   "fp": "32dd64d134e4f43d4d663f8071b8ee4254105bc8",
   "keys_json": "[\"ETR\"]",
   "facts_json": null,
   "status": "sent",
   "source": "thread",
   "source_ref": "note:39351:1795819380000:65031318",
   "at": 1795819380000,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_ea0f172d21ec5602",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "decisiv",
   "what": "asks",
   "fp": "c2a1e1653b40b8012bb1df941b065fc1301f0dd4",
   "keys_json": "[\"REVISED_ETR\"]",
   "facts_json": null,
   "status": "sent",
   "source": "thread",
   "source_ref": "note:39351:1795914540000:75309df3",
   "at": 1795914540000,
   "updated_at": 1795979152042
  },
  {
   "ledger_id": "fl_ccf64f9c97975016",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "channel": "decisiv",
   "what": "asks",
   "fp": "c2a1e1653b40b8012bb1df941b065fc1301f0dd4",
   "keys_json": "[\"REVISED_ETR\"]",
   "facts_json": null,
   "status": "sent",
   "source": "write_gate",
   "source_ref": "rw_mx156c91954bb6",
   "at": 1795914587286,
   "updated_at": 1795979002128
  }
 ],
 "commitments": [
  {
   "msg_key": "39351|oem|1793799300000|51790decf29f89f44801c3090e674950c9e18336",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "side": "oem",
   "source": "decisiv",
   "at": 1793799300000,
   "due_at": null,
   "kind": null,
   "text": "Current Case — VAS attempt to call M&K Truck Center Dunmore PA, no answer in service dept. Could we get an update on this unit, please. Thank you.",
   "via": "pending_ai",
   "confidence": null,
   "ai_tried": 1,
   "created_at": 1795979152042
  },
  {
   "msg_key": "39351|dealer|1794491580000|6fa0cb427e98213d42e162f9c0f8c5f59ba2b996",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "side": "dealer",
   "source": "decisiv",
   "at": 1794491580000,
   "due_at": null,
   "kind": null,
   "text": "ed on 39582 this one will be brought in to start repairs.",
   "via": "pending_ai",
   "confidence": null,
   "ai_tried": 1,
   "created_at": 1795979152042
  },
  {
   "msg_key": "39351|oem|1795470300000|8d8e2d71c0576c2b962b04afeb9fad0b0a87aa68",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "side": "oem",
   "source": "decisiv",
   "at": 1795470300000,
   "due_at": 1795644000000,
   "kind": "call",
   "text": "y are working on repairs for this unit, advised checking back in on Wednesday for more information on this unit.",
   "via": "parser",
   "confidence": 1,
   "ai_tried": 0,
   "created_at": 1795979152042
  },
  {
   "msg_key": "39351|oem|1795804800000|843511f1a7fdcd2eecec9c9c32ea8996cf772f6c",
   "unit_id": "39351",
   "episode_key": "3064d59e-65d7-471c-8fce-ce87bc947a31:21383146",
   "side": "oem",
   "source": "decisiv",
   "at": 1795804800000,
   "due_at": 1796076000000,
   "kind": "follow_up",
   "text": "ed today (reached out to dealer) - VAS will follow up Monday thank you",
   "via": "parser",
   "confidence": 1,
   "ai_tried": 0,
   "created_at": 1795979152042
  }
 ],
 "followups": []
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
