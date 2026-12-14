/**
 * The industry sections added after the original categories: one module per
 * industry, combined here so automation-directory.ts stays a single import.
 */

import { AGRICULTURE_DIRECTORY } from "./automation-directory-agriculture";
import { AUTOMOTIVE_DIRECTORY } from "./automation-directory-automotive";
import { EDUCATION_DIRECTORY } from "./automation-directory-education";
import { ENERGY_DIRECTORY } from "./automation-directory-energy";
import { FIELD_SERVICES_DIRECTORY } from "./automation-directory-field-services";
import { FITNESS_DIRECTORY } from "./automation-directory-fitness";
import { HEALTHCARE_DIRECTORY } from "./automation-directory-healthcare";
import { HOSPITALITY_DIRECTORY } from "./automation-directory-hospitality";
import { INSURANCE_DIRECTORY } from "./automation-directory-insurance";
import { MEDIA_DIRECTORY } from "./automation-directory-media-events";
import { NONPROFIT_DIRECTORY } from "./automation-directory-nonprofit";
import { PROFESSIONAL_SERVICES_DIRECTORY } from "./automation-directory-professional-services";
import { RETAIL_DIRECTORY } from "./automation-directory-retail";
import { TRANSPORTATION_DIRECTORY } from "./automation-directory-transportation";

export const MORE_DIRECTORY = [
  ...HEALTHCARE_DIRECTORY,
  ...HOSPITALITY_DIRECTORY,
  ...FIELD_SERVICES_DIRECTORY,
  ...EDUCATION_DIRECTORY,
  ...INSURANCE_DIRECTORY,
  ...AGRICULTURE_DIRECTORY,
  ...ENERGY_DIRECTORY,
  ...NONPROFIT_DIRECTORY,
  ...MEDIA_DIRECTORY,
  ...FITNESS_DIRECTORY,
  ...AUTOMOTIVE_DIRECTORY,
  ...RETAIL_DIRECTORY,
  ...TRANSPORTATION_DIRECTORY,
  ...PROFESSIONAL_SERVICES_DIRECTORY
] as const;
