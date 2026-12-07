const HEARD_KEPT = 512;

const heard = new Set<string>();

export const heardTable = () => heard;

export const firstHearing = (id: string) => {
  if (heard.has(id)) {
    return false;
  }

  heard.add(id);

  for (const oldest of heard) {
    if (heard.size <= HEARD_KEPT) {
      break;
    }

    heard.delete(oldest);
  }

  return true;
};
