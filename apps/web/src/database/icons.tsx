import { ArrowUpRight, Fingerprint, Loader, Phone, UserPen, MousePointerClick, AtSign, Calendar, CheckSquare, Clock, Euro, Hash, Link, List, Paperclip, Percent, Puzzle, Sigma, SquareFunction, Tag, Text, Type, User, UserCheck, CalendarDays, GanttChart, LayoutGrid, SquareKanban, Table2 } from "lucide-react";
import type { PropertyType, ViewType } from "@nibloft/shared";

const VIEW_ICONS: Record<ViewType, typeof Table2> = { table: Table2, board: SquareKanban, list: List, gallery: LayoutGrid, calendar: CalendarDays, timeline: GanttChart };

export function ViewIcon({ type, size = 14 }: { type: ViewType; size?: number }) {
  const Icon = VIEW_ICONS[type] ?? Table2;
  return <Icon size={size} className="shrink-0" />;
}

export function PropertyIcon({ type, size = 14 }: { type: PropertyType; size?: number }) {
  const Icon = {
    title: Type,
    text: Text,
    number: Hash,
    currency: Euro,
    percent: Percent,
    date: Calendar,
    select: Tag,
    multi_select: List,
    status: Loader,
    checkbox: CheckSquare,
    url: Link,
    email: AtSign,
    phone: Phone,
    person: User,
    file: Paperclip,
    created_time: Clock,
    last_edited_time: Clock,
    created_by: UserCheck,
    last_edited_by: UserPen,
    unique_id: Fingerprint,
    relation: ArrowUpRight,
    rollup: Sigma,
    formula: SquareFunction,
    button: MousePointerClick,
    plugin: Puzzle,
  }[type];
  return <Icon size={size} className="shrink-0 text-neutral-400" />;
}
