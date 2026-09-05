function toISODate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function startOfWeek(offsetWeeks: number): Date {
  const now = new Date();
  const day = now.getDay(); // 0 = Sunday
  const monday = new Date(now);
  monday.setDate(now.getDate() - ((day + 6) % 7) - offsetWeeks * 7);
  monday.setHours(0, 0, 0, 0);
  return monday;
}

export interface Range {
  since: string;
  until: string;
}

export const presets: Record<string, () => Range> = {
  "This week": () => ({ since: toISODate(startOfWeek(0)), until: toISODate(new Date()) }),
  "Last week": () => {
    const start = startOfWeek(1);
    const end = new Date(start);
    end.setDate(start.getDate() + 6);
    return { since: toISODate(start), until: toISODate(end) };
  },
  "Last 14 days": () => {
    const start = new Date();
    start.setDate(start.getDate() - 14);
    return { since: toISODate(start), until: toISODate(new Date()) };
  },
  "This month": () => {
    const now = new Date();
    return {
      since: toISODate(new Date(now.getFullYear(), now.getMonth(), 1)),
      until: toISODate(now),
    };
  },
};

export function formatRange({ since, until }: Range): string {
  return `${since} → ${until}`;
}
