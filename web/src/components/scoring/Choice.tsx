/** A row of radio buttons drawn as the site's chips: a real fieldset with a
 *  legend and native radios (arrow keys move the choice), the chip shape on
 *  the label. Shared by the two scoring visuals. */
export function Choice<T extends string | number>({ legend, name, value, options, onChange, class: cls = '' }: {
  legend: string;
  name: string;
  value: T | null;
  options: readonly { value: T; label: string }[];
  onChange: (v: T) => void;
  class?: string;
}) {
  return (
    <fieldset class={`svchoice ${cls}`}>
      <legend class="svchoice__legend">{legend}</legend>
      <div class="svchoice__opts">
        {options.map((o) => (
          <label key={String(o.value)} class="svchoice__opt">
            <input
              type="radio"
              name={name}
              value={String(o.value)}
              checked={value === o.value}
              onChange={() => onChange(o.value)}
            />
            <span class="chip">{o.label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
