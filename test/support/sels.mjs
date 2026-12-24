// The items of a buildList list as the ids the engine uses: `run:<key>` for a journal entry, `job:<machine>/<id>` for a process row.
export const sels = (items) => items.map((i) => (i.run ? `run:${i.run.e.key}` : `job:${i.m.id}/${i.j.id}`));
