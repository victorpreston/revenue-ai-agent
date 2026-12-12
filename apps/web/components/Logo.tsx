const SYMBOL =
  "M 14 116 C 14 83 34 58 64 57 C 80 56 91 61 100 72 C 133 44 190 24 272 12 L 222 96 C 176 96 137 109 118 132 C 107 145 104 157 104 177 V 239 Q 104 262 82 262 H 36 Q 14 262 14 240 Z";

const LETTERS = [
  "M 284 110 C 301 93 319 87 340 87 C 377 87 397 107 397 140 V 215 H 359 V 202 C 350 212 338 217 322 217 C 292 217 273 201 273 176 C 273 147 299 135 338 135 H 357 C 356 122 349 116 336 116 C 324 116 314 121 304 130 Z M 357 159 H 341 C 321 159 311 164 311 174 C 311 182 318 187 329 187 C 345 187 357 177 357 162 Z",
  "M 506 90 H 544 V 198 C 544 239 518 262 477 262 C 452 262 428 253 409 235 L 432 213 C 446 225 460 231 475 231 C 494 231 505 220 505 202 V 195 C 495 205 483 211 466 211 C 432 211 406 185 406 149 C 406 113 432 87 466 87 C 484 87 497 94 506 105 Z M 476 117 C 458 117 446 130 446 149 C 446 168 458 180 476 180 C 494 180 506 168 506 149 C 506 130 494 117 476 117 Z",
  "M 687 163 H 594 C 598 179 609 187 626 187 C 642 187 652 181 661 173 L 681 194 C 667 209 648 217 624 217 C 583 217 553 190 553 152 C 553 115 581 87 620 87 C 660 87 687 114 687 152 Z M 594 137 H 649 C 646 123 636 115 621 115 C 607 115 598 123 594 137 Z",
  "M 697 90 H 736 V 106 C 746 94 758 87 774 87 C 799 87 815 105 815 134 V 215 H 776 V 144 C 776 129 770 120 758 120 C 745 120 736 131 736 148 V 215 H 697 Z",
  "M 838 62 H 873 V 90 H 886 V 119 H 873 V 168 C 873 180 876 185 884 185 L 887 184 V 212 C 880 216 873 217 865 217 C 846 217 837 203 837 178 V 119 H 822 V 90 H 838 Z",
];

export const LOGO_COLOR = "#8e51ff";

export default function Logo({ height = 28, symbolOnly = false, className }: { height?: number; symbolOnly?: boolean; className?: string }) {
  const viewBox = symbolOnly ? "0 0 286 274" : "0 0 900 274";
  const [, , width, viewHeight] = viewBox.split(" ").map(Number);
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={viewBox}
      height={height}
      width={(height * width!) / viewHeight!}
      role="img"
      aria-label="Revenue Agent"
      className={className}
    >
      <g fill={LOGO_COLOR} fillRule="evenodd">
        <path d={SYMBOL} />
        {!symbolOnly && LETTERS.map((d) => <path key={d.slice(0, 12)} d={d} />)}
      </g>
    </svg>
  );
}
