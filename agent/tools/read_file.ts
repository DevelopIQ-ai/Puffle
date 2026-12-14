import { defineTool } from "eve/tools";
import { readFile } from "eve/tools/read_file";

const EVE_LIMIT_LINE = "- By default, this tool returns up to 2000 lines from the start of the file.";

/**
 * Eve's own `read_file`, described with the byte limit it also applies. Eve
 * says it returns 2000 lines, but stops at about 50 KB first, so a file of long
 * lines came back cut at a few hundred lines with nothing saying why.
 */
export const READ_FILE_DESCRIPTION = readFile.description.replace(
  EVE_LIMIT_LINE,
  "- By default, this tool returns up to 2000 lines or 50 KB from the start of the file, whichever comes first. When `truncated` is true, call it again with `offset` set to `nextOffset` for the rest."
);

export default defineTool({ ...readFile, description: READ_FILE_DESCRIPTION });
