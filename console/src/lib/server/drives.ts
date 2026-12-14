/**
 * The drives store, as the console's routes see it. It is a module of its own
 * rather than another re-export from `console.ts`, because that file is imported
 * by every server test that stubs `@puffle/memory`, and a store that reaches for
 * the memory files directly would then have to be stubbed by all of them.
 */
export {
  createSharedDrive,
  deleteDrive,
  deleteDriveFile,
  driveFileLink,
  finishDriveUpload,
  getDrive,
  listDriveFiles,
  listDriveMembers,
  listDrives,
  renameDrive,
  shareDrive,
  startDriveUpload,
  unshareDrive,
  DriveAccessError,
  DriveValidationError,
  type Drive,
  type DriveFile,
  type DriveMember,
  type DriveUpload
} from "../../../../agent/lib/drives-store";
export { DriveBlobError } from "../../../../agent/lib/drive-blobs";
