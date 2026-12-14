/**
 * The shared vocabulary of the automations directory, in its own module so the
 * two catalog files can both use it: automation-directory.ts holds the core
 * entries and automation-directory-extra.ts holds the long tail. Type imports
 * between the three are type-only, so nothing here creates a runtime cycle.
 */

import type { AutomationDirectoryChoice } from "./automation-directory";

/** Closing rule shared by every entry, so no run invents what it could not read. */
export const HONESTY = `If a source is not connected, or answers with nothing, say which one in a single closing line instead of filling the gap. Never invent a name, a number, a status or a link.`;

/**
 * Choices several entries share, so the same source is offered the same way
 * everywhere. Only the option lines differ per source: they are the sentence
 * a picked option earns inside the standing instructions.
 */
export const MEETING_NOTES_CHOICE: AutomationDirectoryChoice = {
  label: "meeting notes",
  options: [
    { label: "Granola", plugin: "granola", line: "Meeting notes live in Granola." },
    { label: "Fireflies", address: "https://fireflies.ai", line: "Meeting notes live in Fireflies." },
    { label: "Read.ai", address: "https://www.read.ai", line: "Meeting notes live in Read.ai." },
    { label: "Fathom", address: "https://fathom.video", line: "Meeting notes live in Fathom." }
  ]
};

export const CRM_CHOICE: AutomationDirectoryChoice = {
  label: "CRM",
  options: [
    { label: "HubSpot", plugin: "hubspot", line: "The CRM is HubSpot." },
    { label: "Salesforce", address: "https://www.salesforce.com", line: "The CRM is Salesforce." },
    { label: "Pipedrive", address: "https://www.pipedrive.com", line: "The CRM is Pipedrive." }
  ]
};

export const ISSUE_TRACKER_CHOICE: AutomationDirectoryChoice = {
  label: "issue tracker",
  options: [
    { label: "Linear", plugin: "linear", line: "Work tracking lives in Linear." },
    { label: "Jira", address: "https://www.atlassian.com", line: "Work tracking lives in Jira." },
    { label: "Asana", address: "https://asana.com", line: "Work tracking lives in Asana." },
    { label: "Monday.com", address: "https://monday.com", line: "Work tracking lives in Monday.com." }
  ]
};

export const CODE_HOST_CHOICE: AutomationDirectoryChoice = {
  label: "code host",
  options: [
    { label: "GitHub", plugin: "github", line: "Code lives on GitHub." },
    { label: "GitLab", address: "https://gitlab.com", line: "Code lives on GitLab." },
    { label: "Bitbucket", address: "https://bitbucket.org", line: "Code lives on Bitbucket." }
  ]
};

export const PROJECT_DATA_CHOICE: AutomationDirectoryChoice = {
  label: "project data",
  options: [
    { label: "Procore", address: "https://www.procore.com", line: "Project data lives in Procore." },
    { label: "Autodesk Build", address: "https://www.autodesk.com", line: "Project data lives in Autodesk Build." },
    { label: "Google Drive", plugin: "google-drive-composio", line: "Project data is filed in Google Drive." },
    { label: "Email", plugin: "gmail-composio", line: "Project data arrives over email." }
  ]
};

export const SPREADSHEET_CHOICE: AutomationDirectoryChoice = {
  label: "figures",
  options: [
    { label: "Google Drive", plugin: "google-drive-composio", line: "The figures are filed in Google Drive." },
    { label: "Email", plugin: "gmail-composio", line: "The figures arrive over email." },
    { label: "Supabase", plugin: "supabase", line: "The figures live in a Supabase table." }
  ]
};

export const TRACKING_CHOICE: AutomationDirectoryChoice = {
  label: "shipment tracking",
  options: [
    { label: "Email updates", plugin: "gmail-composio", line: "Tracking and carrier updates arrive over email." },
    { label: "project44", address: "https://www.project44.com", line: "Shipment tracking lives in project44." },
    { label: "FourKites", address: "https://www.fourkites.com", line: "Shipment tracking lives in FourKites." }
  ]
};

export const REVIEW_PLATFORM_CHOICE: AutomationDirectoryChoice = {
  label: "reviews",
  options: [
    { label: "Email", plugin: "gmail-composio", line: "New reviews arrive over email." },
    { label: "Yotpo", address: "https://www.yotpo.com", line: "Reviews live in Yotpo." },
    { label: "Okendo", address: "https://okendo.io", line: "Reviews live in Okendo." },
    { label: "Trustpilot", address: "https://www.trustpilot.com", line: "Reviews live in Trustpilot." }
  ]
};

export const SUPPORT_DESK_CHOICE: AutomationDirectoryChoice = {
  label: "support desk",
  options: [
    { label: "Zendesk", address: "https://www.zendesk.com", line: "The support desk is Zendesk." },
    { label: "Intercom", address: "https://www.intercom.com", line: "The support desk is Intercom." },
    { label: "Email", plugin: "gmail-composio", line: "Support mail arrives over email." },
    { label: "HubSpot", plugin: "hubspot", line: "The support desk is HubSpot." }
  ]
};

export const ACCOUNTING_CHOICE: AutomationDirectoryChoice = {
  label: "accounting",
  options: [
    { label: "QuickBooks", address: "https://quickbooks.intuit.com", line: "The ledger is QuickBooks." },
    { label: "Xero", address: "https://www.xero.com", line: "The ledger is Xero." },
    { label: "NetSuite", address: "https://www.netsuite.com", line: "The ledger is NetSuite." },
    { label: "Email", plugin: "gmail-composio", line: "The books arrive over email." }
  ]
};

export const COMMERCE_CHOICE: AutomationDirectoryChoice = {
  label: "store",
  options: [
    { label: "Shopify", address: "https://www.shopify.com", line: "The store is Shopify." },
    { label: "Stripe", plugin: "stripe", line: "The store runs on Stripe." },
    { label: "Square", address: "https://squareup.com", line: "The store is Square." },
    { label: "WooCommerce", address: "https://woocommerce.com", line: "The store is WooCommerce." }
  ]
};

export const DOCUMENTS_CHOICE: AutomationDirectoryChoice = {
  label: "documents",
  options: [
    { label: "Google Drive", plugin: "google-drive-composio", line: "Documents are filed in Google Drive." },
    { label: "Notion", plugin: "notion", line: "Documents live in Notion." },
    { label: "Email", plugin: "gmail-composio", line: "Documents arrive over email." },
    { label: "Dropbox", address: "https://www.dropbox.com", line: "Documents are filed in Dropbox." }
  ]
};

export const HRIS_CHOICE: AutomationDirectoryChoice = {
  label: "people records",
  options: [
    { label: "Email", plugin: "gmail-composio", line: "People updates arrive over email." },
    { label: "BambooHR", address: "https://www.bamboohr.com", line: "People records live in BambooHR." },
    { label: "Rippling", address: "https://www.rippling.com", line: "People records live in Rippling." },
    { label: "Gusto", address: "https://gusto.com", line: "People records live in Gusto." }
  ]
};

export const ERP_CHOICE: AutomationDirectoryChoice = {
  label: "ERP",
  options: [
    { label: "Email", plugin: "gmail-composio", line: "Plant figures arrive over email." },
    { label: "SAP", address: "https://www.sap.com", line: "Plant data lives in SAP." },
    { label: "NetSuite", address: "https://www.netsuite.com", line: "Plant data lives in NetSuite." },
    { label: "Supabase", plugin: "supabase", line: "Plant data lives in a Supabase table." }
  ]
};

export const CASE_DATA_CHOICE: AutomationDirectoryChoice = {
  label: "case data",
  options: [
    { label: "Clio", address: "https://www.clio.com", line: "Case data lives in Clio." },
    { label: "MyCase", address: "https://www.mycase.com", line: "Case data lives in MyCase." },
    { label: "Email", plugin: "gmail-composio", line: "Case data arrives over email." },
    { label: "Google Drive", plugin: "google-drive-composio", line: "Case files sit in Google Drive." }
  ]
};

export const PROPERTY_DATA_CHOICE: AutomationDirectoryChoice = {
  label: "property data",
  options: [
    { label: "Email", plugin: "gmail-composio", line: "Property data arrives over email." },
    { label: "AppFolio", address: "https://www.appfolio.com", line: "Property data lives in AppFolio." },
    { label: "Buildium", address: "https://www.buildium.com", line: "Property data lives in Buildium." },
    { label: "Google Drive", plugin: "google-drive-composio", line: "Property files sit in Google Drive." }
  ]
};

export const HIRING_CHOICE: AutomationDirectoryChoice = {
  label: "applicant tracking",
  options: [
    { label: "Greenhouse", address: "https://www.greenhouse.com", line: "Candidates are tracked in Greenhouse." },
    { label: "Lever", address: "https://www.lever.co", line: "Candidates are tracked in Lever." },
    { label: "Email", plugin: "gmail-composio", line: "Candidate updates arrive over email." },
    { label: "Notion", plugin: "notion", line: "Candidates are tracked in Notion." }
  ]
};

export const EMAIL_PLATFORM_CHOICE: AutomationDirectoryChoice = {
  label: "email platform",
  options: [
    { label: "Instantly", plugin: "instantly", line: "Outbound mail runs on Instantly." },
    { label: "Mailchimp", address: "https://mailchimp.com", line: "Email campaigns run on Mailchimp." },
    { label: "Customer.io", address: "https://customer.io", line: "Email campaigns run on Customer.io." }
  ]
};

export const FLEET_CHOICE: AutomationDirectoryChoice = {
  label: "fleet",
  options: [
    { label: "Email", plugin: "gmail-composio", line: "Fleet updates arrive over email." },
    { label: "Samsara", address: "https://www.samsara.com", line: "Fleet telemetry lives in Samsara." },
    { label: "Motive", address: "https://gomotive.com", line: "Fleet telemetry lives in Motive." }
  ]
};

export const FIELD_SERVICE_CHOICE: AutomationDirectoryChoice = {
  label: "field systems",
  options: [
    { label: "ServiceTitan", address: "https://www.servicetitan.com", line: "Field work runs on ServiceTitan." },
    { label: "Jobber", address: "https://getjobber.com", line: "Field work runs on Jobber." },
    { label: "Email", plugin: "gmail-composio", line: "Field updates arrive over email." }
  ]
};

export const ADS_CHOICE: AutomationDirectoryChoice = {
  label: "ad data",
  options: [
    { label: "Google Ads", address: "https://ads.google.com", line: "Ad data comes from Google Ads." },
    { label: "Meta Ads", address: "https://www.facebook.com", line: "Ad data comes from Meta Ads." },
    { label: "Email", plugin: "gmail-composio", line: "Ad reports arrive over email." }
  ]
};

export const LEAD_SOURCE_CHOICE: AutomationDirectoryChoice = {
  label: "lead sources",
  options: [
    { label: "Apollo", plugin: "apollo", line: "Prospects are enriched with Apollo." },
    { label: "Email", plugin: "gmail-composio", line: "Leads arrive over email." },
    { label: "HubSpot", plugin: "hubspot", line: "Leads live in HubSpot." }
  ]
};

export const POS_CHOICE: AutomationDirectoryChoice = {
  label: "point of sale",
  options: [
    { label: "Square", address: "https://squareup.com", line: "The point of sale is Square." },
    { label: "Toast", address: "https://pos.toasttab.com", line: "The point of sale is Toast." },
    { label: "Clover", address: "https://www.clover.com", line: "The point of sale is Clover." },
    { label: "Lightspeed", address: "https://www.lightspeedhq.com", line: "The point of sale is Lightspeed." }
  ]
};

export const PRACTICE_MGMT_CHOICE: AutomationDirectoryChoice = {
  label: "practice software",
  options: [
    { label: "Dentrix", address: "https://www.dentrix.com", line: "Practice management runs on Dentrix." },
    { label: "athenahealth", address: "https://www.athenahealth.com", line: "Practice management runs on athenahealth." },
    { label: "SimplePractice", address: "https://www.simplepractice.com", line: "Practice management runs on SimplePractice." },
    { label: "Jane App", address: "https://jane.app", line: "Practice management runs on Jane App." },
    { label: "Email", plugin: "gmail-composio", line: "Practice updates arrive over email." }
  ]
};

export const HOTEL_PMS_CHOICE: AutomationDirectoryChoice = {
  label: "hotel system",
  options: [
    { label: "Cloudbeds", address: "https://www.cloudbeds.com", line: "The property system is Cloudbeds." },
    { label: "Mews", address: "https://www.mews.com", line: "The property system is Mews." },
    { label: "Opera Cloud", address: "https://www.oracle.com/hospitality/", line: "The property system is Opera Cloud." },
    { label: "Email", plugin: "gmail-composio", line: "Guest and booking updates arrive over email." }
  ]
};

export const RESERVATION_CHOICE: AutomationDirectoryChoice = {
  label: "reservations",
  options: [
    { label: "OpenTable", address: "https://www.opentable.com", line: "Reservations run on OpenTable." },
    { label: "Resy", address: "https://resy.com", line: "Reservations run on Resy." },
    { label: "Tock", address: "https://www.exploretock.com", line: "Reservations run on Tock." },
    { label: "Email", plugin: "gmail-composio", line: "Reservation updates arrive over email." }
  ]
};

export const LMS_CHOICE: AutomationDirectoryChoice = {
  label: "learning platform",
  options: [
    { label: "Canvas", address: "https://www.instructure.com/canvas", line: "The learning platform is Canvas." },
    { label: "Google Classroom", address: "https://classroom.google.com", line: "The learning platform is Google Classroom." },
    { label: "Schoology", address: "https://www.schoology.com", line: "The learning platform is Schoology." },
    { label: "Moodle", address: "https://moodle.org", line: "The learning platform is Moodle." },
    { label: "Email", plugin: "gmail-composio", line: "Class updates arrive over email." }
  ]
};

export const AMS_CHOICE: AutomationDirectoryChoice = {
  label: "agency system",
  options: [
    { label: "Applied Epic", address: "https://www.appliedsystems.com", line: "The agency management system is Applied Epic." },
    { label: "AMS360", address: "https://www.vertafore.com", line: "The agency management system is AMS360." },
    { label: "HawkSoft", address: "https://www.hawksoft.com", line: "The agency management system is HawkSoft." },
    { label: "Email", plugin: "gmail-composio", line: "Policy and carrier updates arrive over email." }
  ]
};

export const AG_DATA_CHOICE: AutomationDirectoryChoice = {
  label: "farm data",
  options: [
    { label: "John Deere Operations Center", address: "https://www.deere.com/en/technology-products/precision-ag-technology/", line: "Field data lives in John Deere Operations Center." },
    { label: "Climate FieldView", address: "https://climate.com", line: "Field data lives in Climate FieldView." },
    { label: "Bushel", address: "https://bushelpowered.com", line: "Grain and contract data live in Bushel." },
    { label: "Email", plugin: "gmail-composio", line: "Field and elevator updates arrive over email." }
  ]
};

export const DONOR_CRM_CHOICE: AutomationDirectoryChoice = {
  label: "donor records",
  options: [
    { label: "Bloomerang", address: "https://bloomerang.co", line: "Donor records live in Bloomerang." },
    { label: "DonorPerfect", address: "https://www.donorperfect.com", line: "Donor records live in DonorPerfect." },
    { label: "Blackbaud", address: "https://www.blackbaud.com", line: "Donor records live in Blackbaud." },
    { label: "Email", plugin: "gmail-composio", line: "Donor updates arrive over email." }
  ]
};

export const GYM_MGMT_CHOICE: AutomationDirectoryChoice = {
  label: "member system",
  options: [
    { label: "Mindbody", address: "https://www.mindbodyonline.com", line: "Member management runs on Mindbody." },
    { label: "Glofox", address: "https://www.glofox.com", line: "Member management runs on Glofox." },
    { label: "PushPress", address: "https://www.pushpress.com", line: "Member management runs on PushPress." },
    { label: "Email", plugin: "gmail-composio", line: "Member updates arrive over email." }
  ]
};

export const DMS_CHOICE: AutomationDirectoryChoice = {
  label: "dealer system",
  options: [
    { label: "CDK", address: "https://www.cdkglobal.com", line: "The dealer system is CDK." },
    { label: "Dealertrack", address: "https://us.dealertrack.com", line: "The dealer system is Dealertrack." },
    { label: "Tekion", address: "https://tekion.com", line: "The dealer system is Tekion." },
    { label: "Email", plugin: "gmail-composio", line: "Dealership updates arrive over email." }
  ]
};

export const TMS_CHOICE: AutomationDirectoryChoice = {
  label: "dispatch system",
  options: [
    { label: "McLeod", address: "https://www.mcleodsoftware.com", line: "Dispatch runs on McLeod." },
    { label: "Rose Rocket", address: "https://www.roserocket.com", line: "Dispatch runs on Rose Rocket." },
    { label: "AscendTMS", address: "https://ascendtms.com", line: "Dispatch runs on AscendTMS." },
    { label: "Email", plugin: "gmail-composio", line: "Load and driver updates arrive over email." }
  ]
};

export const TICKETING_CHOICE: AutomationDirectoryChoice = {
  label: "ticketing",
  options: [
    { label: "Eventbrite", address: "https://www.eventbrite.com", line: "Ticketing runs on Eventbrite." },
    { label: "Ticketmaster", address: "https://www.ticketmaster.com", line: "Ticketing runs on Ticketmaster." },
    { label: "SeatGeek", address: "https://seatgeek.com", line: "Ticketing runs on SeatGeek." },
    { label: "Email", plugin: "gmail-composio", line: "Ticket sales updates arrive over email." }
  ]
};

export const BOOKING_CHOICE: AutomationDirectoryChoice = {
  label: "booking",
  options: [
    { label: "Calendly", address: "https://calendly.com", line: "Booking runs on Calendly." },
    { label: "Acuity", address: "https://www.acuityscheduling.com", line: "Booking runs on Acuity." },
    { label: "Square Appointments", address: "https://squareup.com/appointments", line: "Booking runs on Square Appointments." },
    { label: "Google Calendar", plugin: "google-calendar-composio", line: "Booking runs on Google Calendar." }
  ]
};

export const SOCIAL_CHOICE: AutomationDirectoryChoice = {
  label: "social posting",
  options: [
    { label: "Late", plugin: "late", line: "Social posting runs on Late." },
    { label: "Buffer", address: "https://buffer.com", line: "Social posting runs on Buffer." },
    { label: "Hootsuite", address: "https://www.hootsuite.com", line: "Social posting runs on Hootsuite." },
    { label: "Email", plugin: "gmail-composio", line: "Social reports arrive over email." }
  ]
};

export const PAYMENT_CHOICE: AutomationDirectoryChoice = {
  label: "payments",
  options: [
    { label: "Stripe", plugin: "stripe", line: "Payments run on Stripe." },
    { label: "Square", address: "https://squareup.com", line: "Payments run on Square." },
    { label: "Email", plugin: "gmail-composio", line: "Payment notices arrive over email." }
  ]
};
