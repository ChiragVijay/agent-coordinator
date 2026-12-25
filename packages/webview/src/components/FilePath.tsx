/** A path in one line. The file's name comes first, since a narrow sidebar cuts off the end. */
export function FilePath({ path, title = path }: { path: string; title?: string }) {
  const cut = path.lastIndexOf("/");
  return (
    <span className="path grow" title={title}>
      <span className="cut">{path.slice(cut + 1)}</span>
      {cut > 0 && <span className="muted cut">{path.slice(0, cut)}</span>}
    </span>
  );
}
