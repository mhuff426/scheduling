// The "Add type" dropdown: what a click on an empty calendar date records.
// Shared by every calendar that records days by clicking, so later kinds of
// day are added as options here rather than as new controls.

export interface AddTypeOption<T extends string> { value: T; label: string; }

interface Props<T extends string> {
  options: AddTypeOption<T>[];
  value: T;
  onChange: (value: T) => void;
}

export default function AddTypeSelect<T extends string>({ options, value, onChange }: Props<T>) {
  return (
    <label className="add-type">
      <span className="stat-label">Add type</span>{' '}
      <select aria-label="Add type" value={value} onChange={(e) => onChange(e.target.value as T)}>
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </label>
  );
}
