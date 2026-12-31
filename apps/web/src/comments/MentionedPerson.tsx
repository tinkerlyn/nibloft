import { useUserDirectory } from "../lib/queries";

export function MentionedPerson({ id }: { id: string }) {
  const users = useUserDirectory();
  return (
    <span
      className="rounded bg-blue-50 px-0.5 font-medium text-blue-700 dark:bg-blue-950 dark:text-blue-300"
      data-print-wait={users.isLoading ? "" : undefined}
    >
      @{users.data?.find((user) => user.id === id)?.name ?? "?"}
    </span>
  );
}
