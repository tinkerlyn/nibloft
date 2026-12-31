/**
 * The files in what is pasted or dropped. Not where there is a text, too: a picture of the copied cells or words comes along
 * with them. The text can also be the names of the files.
 */
export function filesIn(data: DataTransfer | null | undefined): File[] {
  const files = [...(data?.files ?? [])];
  const lines = (data?.getData("text/plain") ?? "").split(/[\r\n]+/).filter((line) => line.trim());
  return lines.every((line) => files.some(({ name }) => name === line.trim())) ? files : [];
}
