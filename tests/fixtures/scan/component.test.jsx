const Help = () => <p>Don't press it</p>; it.skip('help PROJ-50', () => {});
const Key = () => <p>Use the ` key</p>;
it.skip('key PROJ-51', () => {});
const Two = () => <b>x</b>; it.skip('two PROJ-52', () => {}); const Three = () => <i>y</i>;
const List = () => (
  <ul className="list" data-x={'a'}>
    <li>Won't work</li><li>it's 1/2</li>
    {items.map((x) => <li key={x}>{x}</li>)}
  </ul>
);
it.skip('list PROJ-53', () => {});
const Frag = () => <><b>a</b><i>b</i></>; it.skip('frag PROJ-54', () => {});
const Self = () => <br />; it.skip('self PROJ-55', () => {});
const ratio = a < b ? 1 : 2; const half = c / 2 / d; it.skip('math PROJ-56', () => {});
