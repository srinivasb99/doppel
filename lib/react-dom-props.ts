/*
 * Prop names @types/react accepts per intrinsic element (event handlers excluded).
 * Generated from JSX.IntrinsicElements of @types/react 19 — attributes outside these
 * sets are emitted through a JSX spread so the generated project still type-checks.
 */

const split = (value: string) => new Set(value.split(" ").filter(Boolean));

export const HTML_TAGS = split(
  "a abbr address area article aside audio b base bdi bdo big blockquote body br button canvas " +
  "caption center cite code col colgroup data datalist dd del details dfn dialog div dl dt em embed " +
  "fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 head header hgroup hr html i iframe img " +
  "input ins kbd keygen label legend li link main map mark menu menuitem meta meter nav noindex " +
  "noscript object ol optgroup option output p param picture pre progress q rp rt ruby s samp " +
  "script search section select slot small source span strong style sub summary sup table tbody td " +
  "template textarea tfoot th thead time title tr track u ul var video wbr webview",
);

export const SVG_TAGS = split(
  "animate animateMotion animateTransform circle clipPath defs desc ellipse feBlend feColorMatrix " +
  "feComponentTransfer feComposite feConvolveMatrix feDiffuseLighting feDisplacementMap " +
  "feDistantLight feDropShadow feFlood feFuncA feFuncB feFuncG feFuncR feGaussianBlur feImage " +
  "feMerge feMergeNode feMorphology feOffset fePointLight feSpecularLighting feSpotLight feTile " +
  "feTurbulence filter foreignObject g image line linearGradient marker mask metadata mpath path " +
  "pattern polygon polyline radialGradient rect set stop svg switch symbol text textPath tspan use " +
  "view",
);

const HTML_GLOBAL_PROPS = split(
  "about accessKey aria-activedescendant aria-atomic aria-autocomplete aria-braillelabel " +
  "aria-brailleroledescription aria-busy aria-checked aria-colcount aria-colindex aria-colindextext " +
  "aria-colspan aria-controls aria-current aria-describedby aria-description aria-details " +
  "aria-disabled aria-dropeffect aria-errormessage aria-expanded aria-flowto aria-grabbed " +
  "aria-haspopup aria-hidden aria-invalid aria-keyshortcuts aria-label aria-labelledby aria-level " +
  "aria-live aria-modal aria-multiline aria-multiselectable aria-orientation aria-owns " +
  "aria-placeholder aria-posinset aria-pressed aria-readonly aria-relevant aria-required " +
  "aria-roledescription aria-rowcount aria-rowindex aria-rowindextext aria-rowspan aria-selected " +
  "aria-setsize aria-sort aria-valuemax aria-valuemin aria-valuenow aria-valuetext autoCapitalize " +
  "autoCorrect autoFocus autoSave className color content contentEditable contextMenu datatype " +
  "defaultChecked defaultValue dir draggable enterKeyHint exportparts hidden id inert inlist " +
  "inputMode is itemID itemProp itemRef itemScope itemType lang nonce part popover popoverTarget " +
  "popoverTargetAction prefix property radioGroup rel resource results rev role security slot " +
  "spellCheck style suppressContentEditableWarning suppressHydrationWarning tabIndex title " +
  "translate typeof unselectable vocab",
);

const SVG_PROPS = split(
  "accentHeight accumulate additive alignmentBaseline allowReorder alphabetic amplitude arabicForm " +
  "aria-activedescendant aria-atomic aria-autocomplete aria-braillelabel " +
  "aria-brailleroledescription aria-busy aria-checked aria-colcount aria-colindex aria-colindextext " +
  "aria-colspan aria-controls aria-current aria-describedby aria-description aria-details " +
  "aria-disabled aria-dropeffect aria-errormessage aria-expanded aria-flowto aria-grabbed " +
  "aria-haspopup aria-hidden aria-invalid aria-keyshortcuts aria-label aria-labelledby aria-level " +
  "aria-live aria-modal aria-multiline aria-multiselectable aria-orientation aria-owns " +
  "aria-placeholder aria-posinset aria-pressed aria-readonly aria-relevant aria-required " +
  "aria-roledescription aria-rowcount aria-rowindex aria-rowindextext aria-rowspan aria-selected " +
  "aria-setsize aria-sort aria-valuemax aria-valuemin aria-valuenow aria-valuetext ascent " +
  "attributeName attributeType autoReverse azimuth baseFrequency baseProfile baselineShift bbox " +
  "begin bias by calcMode capHeight className clip clipPath clipPathUnits clipRule color " +
  "colorInterpolation colorInterpolationFilters colorProfile colorRendering contentScriptType " +
  "contentStyleType crossOrigin cursor cx cy d decelerate descent diffuseConstant direction display " +
  "divisor dominantBaseline dur dx dy edgeMode elevation enableBackground end exponent " +
  "externalResourcesRequired fill fillOpacity fillRule filter filterRes filterUnits floodColor " +
  "floodOpacity focusable fontFamily fontSize fontSizeAdjust fontStretch fontStyle fontVariant " +
  "fontWeight format fr from fx fy g1 g2 glyphName glyphOrientationHorizontal " +
  "glyphOrientationVertical glyphRef gradientTransform gradientUnits hanging height horizAdvX " +
  "horizOriginX href id ideographic imageRendering in in2 intercept k k1 k2 k3 k4 kernelMatrix " +
  "kernelUnitLength kerning keyPoints keySplines keyTimes lang lengthAdjust letterSpacing " +
  "lightingColor limitingConeAngle local markerEnd markerHeight markerMid markerStart markerUnits " +
  "markerWidth mask maskContentUnits maskUnits mathematical max media method min mode name nonce " +
  "numOctaves offset opacity operator order orient orientation origin overflow overlinePosition " +
  "overlineThickness paintOrder panose1 part path pathLength patternContentUnits patternTransform " +
  "patternUnits pointerEvents points pointsAtX pointsAtY pointsAtZ preserveAlpha " +
  "preserveAspectRatio primitiveUnits r radius refX refY renderingIntent repeatCount repeatDur " +
  "requiredExtensions requiredFeatures restart result role rotate rx ry scale seed shapeRendering " +
  "slope slot spacing specularConstant specularExponent speed spreadMethod startOffset stdDeviation " +
  "stemh stemv stitchTiles stopColor stopOpacity strikethroughPosition strikethroughThickness " +
  "string stroke strokeDasharray strokeDashoffset strokeLinecap strokeLinejoin strokeMiterlimit " +
  "strokeOpacity strokeWidth style suppressHydrationWarning surfaceScale systemLanguage tabIndex " +
  "tableValues target targetX targetY textAnchor textDecoration textLength textRendering to " +
  "transform type u1 u2 underlinePosition underlineThickness unicode unicodeBidi unicodeRange " +
  "unitsPerEm vAlphabetic vHanging vIdeographic vMathematical values vectorEffect version vertAdvY " +
  "vertOriginX vertOriginY viewBox viewTarget visibility width widths wordSpacing writingMode x x1 " +
  "x2 xChannelSelector xHeight xlinkActuate xlinkArcrole xlinkHref xlinkRole xlinkShow xlinkTitle " +
  "xlinkType xmlBase xmlLang xmlSpace xmlns xmlnsXlink y y1 y2 yChannelSelector z zoomAndPan",
);

const HTML_TAG_PROPS: Record<string, string> = {
  a: "download href hrefLang media ping referrerPolicy target type",
  area: "alt coords download href hrefLang media referrerPolicy shape target",
  audio: "autoPlay controls controlsList crossOrigin loop mediaGroup muted playsInline preload src",
  base: "href target",
  blockquote: "cite",
  button: "disabled form formAction formEncType formMethod formNoValidate formTarget name type value",
  canvas: "height width",
  col: "span width",
  colgroup: "span",
  data: "value",
  del: "cite dateTime",
  details: "name open",
  dialog: "closedby open",
  embed: "height src type width",
  fieldset: "disabled form name",
  form: "acceptCharset action autoComplete encType method name noValidate target",
  html: "manifest",
  iframe: "allow allowFullScreen allowTransparency frameBorder height loading marginHeight marginWidth name referrerPolicy sandbox scrolling seamless src srcDoc width",
  img: "alt crossOrigin decoding fetchPriority height loading referrerPolicy sizes src srcSet useMap width",
  input: "accept alt autoComplete capture checked disabled form formAction formEncType formMethod formNoValidate formTarget height list max maxLength min minLength multiple name pattern placeholder readOnly required size src step type value width",
  ins: "cite dateTime",
  keygen: "challenge disabled form keyParams keyType name",
  label: "form htmlFor",
  li: "value",
  link: "as blocking charSet crossOrigin fetchPriority href hrefLang imageSizes imageSrcSet integrity media precedence referrerPolicy sizes type",
  map: "name",
  menu: "type",
  meta: "charSet httpEquiv media name",
  meter: "form high low max min optimum value",
  object: "classID data form height name type useMap width wmode",
  ol: "reversed start type",
  optgroup: "disabled label",
  option: "disabled label selected value",
  output: "form htmlFor name",
  param: "name value",
  progress: "max value",
  q: "cite",
  script: "async blocking charSet crossOrigin defer fetchPriority integrity noModule referrerPolicy src type",
  select: "autoComplete disabled form multiple name required size value",
  slot: "name",
  source: "height media sizes src srcSet type width",
  style: "blocking href media precedence scoped type",
  table: "align bgcolor border cellPadding cellSpacing frame rules summary width",
  td: "abbr align colSpan headers height rowSpan scope valign width",
  textarea: "autoComplete cols dirName disabled form maxLength minLength name placeholder readOnly required rows value wrap",
  th: "abbr align colSpan headers rowSpan scope",
  time: "dateTime",
  track: "default kind label src srcLang",
  video: "autoPlay controls controlsList crossOrigin disablePictureInPicture disableRemotePlayback height loop mediaGroup muted playsInline poster preload src width",
  webview: "allowFullScreen allowpopups autosize blinkfeatures disableblinkfeatures disableguestresize disablewebsecurity guestinstance httpreferrer nodeintegration partition plugins preload src useragent webpreferences",
};

const perTagCache = new Map<string, Set<string>>();

/** Is `prop` part of React's typed props for `tag`? */
export function isKnownReactProp(tag: string, prop: string, isSvg: boolean): boolean {
  if (prop.startsWith("data-") || prop.startsWith("aria-")) return true;
  if (isSvg) return SVG_PROPS.has(prop);
  if (HTML_GLOBAL_PROPS.has(prop)) return true;
  let extra = perTagCache.get(tag);
  if (!extra) {
    extra = split(HTML_TAG_PROPS[tag] || "");
    perTagCache.set(tag, extra);
  }
  return extra.has(prop);
}

/** Does React's JSX typing know this element? (Custom elements and obsolete tags need a declaration.) */
export function isKnownReactElement(tag: string, isSvg: boolean): boolean {
  return isSvg ? SVG_TAGS.has(tag) : HTML_TAGS.has(tag);
}
