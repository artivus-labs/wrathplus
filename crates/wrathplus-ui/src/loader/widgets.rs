use mlua::{ObjectLike, Table};

use crate::framexml::{self, Element};
use crate::script::LabelFont;

use super::regions::FontAttrs;
use super::{
    abs_dim, abs_value, children_named, children_named_any, color_of, tex_coords_of, Loader,
};

impl Loader<'_> {
    /// `<StatusBar>` (`0x782ef0`): a reversed `minValue`/`maxValue` pair is swapped, as
    /// `SetMinMaxValues` also does; `drawLayer` is the bar texture's layer, ARTWORK by default.
    pub(super) fn apply_statusbar(&mut self, el: &Element, wrapper: &Table, dbg: &str) {
        if !el.tag.eq_ignore_ascii_case("StatusBar") {
            return;
        }
        let parse = |attr: &str| el.attr(attr).and_then(|v| v.trim().parse::<f32>().ok());
        let (min, max) = (parse("minValue"), parse("maxValue"));
        if min.is_some() || max.is_some() {
            self.call(
                wrapper,
                "SetMinMaxValues",
                (min.unwrap_or(0.0), max.unwrap_or(0.0)),
                dbg,
            );
        }
        if let Some(o) = el.attr("orientation") {
            self.call(wrapper, "SetOrientation", o.to_string(), dbg);
        }
        let layer = el.attr("drawLayer").map(str::to_string);
        for bar in children_named(el, "BarTexture") {
            let color = children_named(bar, "Color").next().map(color_of);
            if let Some(file) = bar.attr("file") {
                self.call(
                    wrapper,
                    "SetStatusBarTexture",
                    (file.to_string(), layer.clone()),
                    dbg,
                );
                // A `<Color>` beside `file=` is discarded, as on any texture (`0x76fe20`);
                // `<BarColor>` is the bar's tint.
            } else if let Some(c) = color {
                self.call(
                    wrapper,
                    "SetStatusBarTexture",
                    (c[0], c[1], c[2], c[3]),
                    dbg,
                );
            }
        }
        for bc in children_named(el, "BarColor") {
            let c = color_of(bc);
            self.call(wrapper, "SetStatusBarColor", (c[0], c[1], c[2], c[3]), dbg);
        }
        if let Some(v) = parse("defaultValue") {
            self.call(wrapper, "SetValue", v, dbg);
        }
    }

    /// `<Button>`, `<CheckButton>` and `<LootButton>` (`0x96fed0`; CheckButton `0x9624d0`): the
    /// state textures with their own layout and the label, `text=`, the checked textures and
    /// `checked`, then the per-state fonts. `$parent` in a child's anchors is this button.
    pub(super) fn apply_button(
        &mut self,
        el: &Element,
        wrapper: &Table,
        self_name: &str,
        dbg: &str,
    ) {
        let is_check = el.tag.eq_ignore_ascii_case("CheckButton");
        // A `<LootButton>` loads exactly as a Button: its `LoadXML` slot holds `CSimpleButton`'s
        // pointer (`0x804594[2]` = `0x81c7c8[2]`).
        if !is_check
            && !el.tag.eq_ignore_ascii_case("Button")
            && !el.tag.eq_ignore_ascii_case("LootButton")
        {
            return;
        }
        let tex = |raw: &Element, method: &str, this: &mut Self| {
            // A state texture may inherit a virtual `<Texture>`, the stock button kit's only
            // form (`UIPanelButtonUpTexture`); it expands like a `<Layers>` region.
            let expanded = this.expand_region(raw);
            let t = &expanded;
            // The reference sends all four state textures through the `<Layers>` texture adder
            // (`0x6f26f0`, from `0x778903`), so a `<Color>` is the region's own colour fill; the
            // Lua setter has no colour form (`0x781970`). `""` creates the slot unpainted.
            let color = children_named(t, "Color").next().map(color_of);
            // Each element is a new texture (`0x815f40`), appended to the region list as it is
            // made; the slot store destroys the one it replaces (`0x96f920`, `0x96f3c0`,
            // CheckButton `0x962559`). So a template's texture redeclared by the frame leaves the
            // list and the new one joins the tail: clearing with nil frees the old region, and the
            // path setter below then makes a new one.
            let getter = method.replacen("Set", "Get", 1);
            if wrapper.call_method::<Table>(getter.as_str(), ()).is_ok() {
                this.call(wrapper, method, mlua::Value::Nil, dbg);
            }
            match t.attr("file") {
                Some(file) => this.call(wrapper, method, file.to_string(), dbg),
                None => this.call(wrapper, method, String::new(), dbg),
            }
            if let Ok(region) = wrapper.call_method::<Table>(getter.as_str(), ()) {
                this.apply_parent_key(t, wrapper, &region);
                if let (None, Some(c)) = (t.attr("file"), color) {
                    this.call_region(&region, "SetTexture", (c[0], c[1], c[2], c[3]), dbg);
                }
                if let Some(mode) = t.attr("alphaMode") {
                    this.call_region(&region, "SetBlendMode", mode.to_string(), dbg);
                }
                // The setter gave the region the runtime path's implicit anchors, but the XML
                // path places the authored ones first and the implicit step after (`0x778903`):
                // clear, lay out, then re-run it, or a leftover implicit corner would pin it.
                this.call_region(&region, "ClearAllPoints", (), dbg);
                this.apply_region_layout(t, &region, self_name, dbg, FontAttrs::Own);
                if let Err(e) = crate::script::implicit_creation_anchor_lua(this.lua, &region) {
                    this.report
                        .errors
                        .push(format!("{dbg}: implicit anchor: {e}"));
                }
                if let Some(tc) = tex_coords_of(t) {
                    this.call_region(&region, "SetTexCoord", tc, dbg);
                }
                // A named state texture is published both ways: the region registry for its
                // `GetName()`, `_G` for `getglobal` and a sibling's `relativeTo`.
                if let Some(rname) = t.name().map(|raw| framexml::resolve_name(raw, self_name)) {
                    crate::script::region::publish_region_name(this.lua(), &rname, &region);
                    if let Err(e) = this.lua().globals().set(rname.clone(), region) {
                        this.report
                            .warnings
                            .push(format!("{dbg}: state-texture global '{rname}': {e}"));
                    }
                }
            }
        };
        // `<ButtonText>` is a FontString made where the loop meets it (`0x815fa0`), then made the
        // label (`0x96f7b0`: the same parent, so it keeps its place). `<NormalText>`, which disowns
        // its font attributes, and the `*Text` font spellings are 1.12's (`0x778b7b`, `0x778bf4`),
        // kept here; 12340's loop has no such tags.
        let label = |bt: &Element, this: &mut Self| {
            let font_attrs = if bt.tag.eq_ignore_ascii_case("NormalText") {
                FontAttrs::Disowned
            } else {
                FontAttrs::Own
            };
            // `text=` is a global-string key (`0x703bf0`).
            let label = match bt.attr("text") {
                Some(raw) => this.resolve_text(raw, dbg),
                None => String::new(),
            };
            // Every element is a new FontString (`SetText("")` would make none, `0x96f860`), named
            // when it has a name so `GetName()` answers. A label the button already has, a
            // template's, is destroyed by the label store (`0x96f7b0` deletes the one it
            // replaces), as `SetFontString` does here; the new one stays at the tail.
            let bt_name = bt.name().map(|raw| framexml::resolve_name(raw, self_name));
            let named = (bt_name.clone(), Option::<String>::None);
            match wrapper.call_method::<Table>("CreateFontString", named) {
                Ok(fs) => this.call(wrapper, "SetFontString", fs, dbg),
                Err(e) => this
                    .report
                    .warnings
                    .push(format!("{dbg}: ButtonText CreateFontString: {e}")),
            }
            this.call(wrapper, "SetText", label, dbg);
            if let Ok(region) = wrapper.call_method::<Table>("GetFontString", ()) {
                // Clear, lay out, then the implicit step, as both reference legs do (`0x6f27f5`,
                // `0x778b96`); the button's own adopter anchor never fires on them (`0x778d5f`).
                // On `<NormalText>` the justify is the Normal font's, so the implicit anchor reads
                // the ctor's CENTER (`0x212`); the justify still reaches the paint (`0x784111`).
                this.call_region(&region, "ClearAllPoints", (), dbg);
                this.apply_region_layout(bt, &region, self_name, dbg, font_attrs);
                if let Err(e) = crate::script::implicit_creation_anchor_lua(this.lua, &region) {
                    this.report
                        .errors
                        .push(format!("{dbg}: implicit anchor: {e}"));
                }
                // Wrath's `parentKey="normalText"` (`QuestLogFrame.xml`'s title button).
                this.apply_parent_key(bt, wrapper, &region);
                // Published both ways, like a named state texture.
                if let Some(rname) = bt_name {
                    crate::script::region::publish_region_name(this.lua(), &rname, &region);
                    if let Err(e) = this.lua().globals().set(rname.clone(), region) {
                        this.report
                            .warnings
                            .push(format!("{dbg}: ButtonText global '{rname}': {e}"));
                    }
                }
            }
        };
        // 12340's Button loop (`0x96fed0`) walks the children once, after the `<Layers>` regions
        // (`0x4932c0`): each state texture and the label is made as it is met, and joins the region
        // list then (`0x4880e0` → `0x490640`), so `GetRegions` answers them in document order.
        // Labelled: 12340 runs this loop once per template and once for the frame (`0x76985c`), and
        // stores only a pass's last `<ButtonText>` as the label, after its loop; a second one in
        // the same element stays in the list unowned. Here the merged children run as one pass:
        // a later pass's `<Layers>` regions precede an earlier pass's state textures, and every
        // repeated label replaces the one before it.
        const STATES: [(&str, &str); 4] = [
            ("NormalTexture", "SetNormalTexture"),
            ("PushedTexture", "SetPushedTexture"),
            ("DisabledTexture", "SetDisabledTexture"),
            ("HighlightTexture", "SetHighlightTexture"),
        ];
        for child in &el.children {
            if let Some(&(_, setter)) = STATES
                .iter()
                .find(|(t, _)| child.tag.eq_ignore_ascii_case(t))
            {
                tex(child, setter, self);
            } else if ["ButtonText", "NormalText"]
                .iter()
                .any(|t| child.tag.eq_ignore_ascii_case(t))
            {
                label(child, self);
            }
        }
        // After the loop (`0x970275`): with no label yet, a non-empty `text=` makes one (`0x96f860`).
        if let Some(text) = el.attr("text") {
            // A global-string key (`0x703bf0`): `text="DELETE"` reads "Delete".
            let text = self.resolve_text(text, dbg);
            self.call(wrapper, "SetText", text, dbg);
        }
        // CheckButton's own loop (`0x9624d0`) runs after the whole Button load, `text=` included.
        if is_check {
            for child in &el.children {
                if child.tag.eq_ignore_ascii_case("CheckedTexture") {
                    tex(child, "SetCheckedTexture", self);
                } else if child.tag.eq_ignore_ascii_case("DisabledCheckedTexture") {
                    tex(child, "SetDisabledCheckedTexture", self);
                }
            }
            if let Some(c) = el.attr("checked") {
                let checked = c.eq_ignore_ascii_case("true") || c == "1";
                self.call(wrapper, "SetChecked", checked, dbg);
            }
        }
        // The per-state fonts, two spellings each; every occurrence applies, in document order.
        for (children, method, which) in [
            (
                ["NormalFont", "NormalText"],
                "SetTextFontObject",
                LabelFont::Normal,
            ),
            (
                ["HighlightFont", "HighlightText"],
                "SetHighlightFontObject",
                LabelFont::Highlight,
            ),
            (
                ["DisabledFont", "DisabledText"],
                "SetDisabledFontObject",
                LabelFont::Disabled,
            ),
        ] {
            for f in children_named_any(el, &children) {
                // `<Font>`-typed elements (`0x778bf4` → `0x783c30`): `inherits=` and `font=` land
                // in one slot and `font=` wins (`0x783d22`). `style=` is 2.0's spelling of the
                // font object (`<NormalFont style="GameFontNormalLeft"/>`).
                for attr in ["style", "inherits", "font"] {
                    if let Some(name) = f.attr(attr) {
                        self.call(wrapper, method, name.to_string(), dbg);
                    }
                }
                // A `justifyH` here is a local write on that state's font, never the label
                // (`0x783c30`); the button reads it to anchor a label it makes later (`0x778d20`).
                if let Some(j) = f.attr("justifyH") {
                    match crate::justify::parse_h(j) {
                        crate::justify::Set::To(jh) => {
                            if let Err(e) = crate::script::set_label_font_justify_h_lua(
                                self.lua, wrapper, which, jh,
                            ) {
                                self.report
                                    .errors
                                    .push(format!("{dbg}: <{}> justifyH: {e}", f.tag));
                            }
                        }
                        // Reported, not modelled: the reference clears the axis on a cross-axis
                        // token and raises on a non-token.
                        _ => self.report.warnings.push(format!(
                            "{dbg}: <{}> justifyH=\"{j}\" is not a horizontal token — ignored",
                            f.tag
                        )),
                    }
                }
            }
        }
    }

    /// `<EditBox>` (`0x779fb0`). An absent flag keeps the ctor's, where `autoFocus` is on and the
    /// rest off (`0x779a29`, `0x77a0b3`), so flags are read presence-aware: `autoFocus="false"`
    /// clears. The reference also skips an empty `autoFocus` (`0x77a0b8`), which clears here.
    /// `blinkSpeed` is the caret half-period (`E+0x370`).
    /// Wrath's frame flags and `<PushedTextOffset>`, forwarded where the frame has the setter.
    pub(super) fn apply_wrath_frame_flags(&mut self, el: &Element, wrapper: &Table, dbg: &str) {
        let has = |m: &str| {
            wrapper
                .get::<Option<mlua::Function>>(m)
                .ok()
                .flatten()
                .is_some()
        };
        for (attr, method) in [
            (
                "motionScriptsWhileDisabled",
                "SetMotionScriptsWhileDisabled",
            ),
            ("reverse", "SetReverse"),
            ("drawEdge", "SetDrawEdge"),
            ("rotatesTexture", "SetRotatesTexture"),
            ("countInvisibleLetters", "SetCountInvisibleLetters"),
        ] {
            if let Some(on) = el.attr_bool_opt(attr) {
                if has(method) {
                    if let Err(e) = wrapper.call_method::<()>(method, on) {
                        self.report.errors.push(format!("{dbg}: {method}: {e}"));
                    }
                }
            }
        }
        // `registerForClicks="AnyUp, RightButtonDown"`: RegisterForClicks with each token.
        if let Some(list) = el.attr("registerForClicks") {
            if has("RegisterForClicks") {
                let tokens: Vec<String> = list
                    .split(|c: char| c == ',' || c.is_whitespace())
                    .filter(|t| !t.is_empty())
                    .map(str::to_string)
                    .collect();
                if let Err(e) = wrapper
                    .call_method::<()>("RegisterForClicks", mlua::Variadic::from_iter(tokens))
                {
                    self.report
                        .errors
                        .push(format!("{dbg}: RegisterForClicks: {e}"));
                }
            }
        }
        if let Some(offset) = children_named(el, "PushedTextOffset").last() {
            let (x, y) = abs_dim(offset);
            if has("SetPushedTextOffset") {
                if let Err(e) = wrapper
                    .call_method::<()>("SetPushedTextOffset", (x.unwrap_or(0.0), y.unwrap_or(0.0)))
                {
                    self.report
                        .errors
                        .push(format!("{dbg}: SetPushedTextOffset: {e}"));
                }
            }
        }
    }

    pub(super) fn apply_editbox(&mut self, el: &Element, wrapper: &Table, dbg: &str) {
        if !el.tag.eq_ignore_ascii_case("EditBox") {
            return;
        }
        if let Some(n) = el
            .attr("letters")
            .and_then(|v| v.trim().parse::<i64>().ok())
        {
            self.call(wrapper, "SetMaxLetters", n, dbg);
        }
        if let Some(n) = el
            .attr("historyLines")
            .and_then(|v| v.trim().parse::<i64>().ok())
        {
            self.call(wrapper, "SetHistoryLines", n, dbg);
        }
        if let Some(s) = el
            .attr("blinkSpeed")
            .and_then(|v| v.trim().parse::<f32>().ok())
        {
            self.call(wrapper, "SetBlinkSpeed", s, dbg);
        }
        if let Some(ins) = children_named(el, "TextInsets").next() {
            let src = children_named(ins, "AbsInset").next().unwrap_or(ins);
            let get = |k: &str| {
                src.attr(k)
                    .and_then(|v| v.trim().parse::<f32>().ok())
                    .unwrap_or(0.0)
            };
            let (l, r, t, b) = (get("left"), get("right"), get("top"), get("bottom"));
            self.call(wrapper, "SetTextInsets", (l, r, t, b), dbg);
        }
        for (attr, method) in [
            ("autoFocus", "SetAutoFocus"),
            ("numeric", "SetNumeric"),
            ("password", "SetPassword"),
            ("multiLine", "SetMultiLine"),
            // One flag behind both spellings (`0x77a6b0`, `0x7996e0`, bit 0x10).
            ("ignoreArrows", "SetAltArrowKeyMode"),
        ] {
            if let Some(on) = el.attr_bool_opt(attr) {
                self.call(wrapper, method, on, dbg);
            }
        }
    }

    /// `<Minimap>` (`0x4ee2b0`): the two model files for the ctor's nine `Model` children, each
    /// the stock model when the attribute is absent, as the reference reads a default string.
    pub(super) fn apply_minimap(&mut self, el: &Element, wrapper: &Table, dbg: &str) {
        if !el.tag.eq_ignore_ascii_case("Minimap") {
            return;
        }
        let arrow = el
            .attr("minimapArrowModel")
            .filter(|s| !s.is_empty())
            .unwrap_or(crate::widget::MINIMAP_DEFAULT_ARROW_MODEL);
        let player = el
            .attr("minimapPlayerModel")
            .filter(|s| !s.is_empty())
            .unwrap_or(crate::widget::MINIMAP_DEFAULT_PLAYER_MODEL);
        if let Err(e) = crate::script::apply_minimap_model_attrs(self.lua, wrapper, arrow, player) {
            self.warn_once(
                "minimap:models",
                format!("{dbg}: <Minimap> model attributes: {e}"),
            );
        }
    }

    /// `<ScrollingMessageFrame>` and `<MessageFrame>`, two loaders (`0x787b20`, `0x785910`): both
    /// take `displayDuration` and `fadeDuration` (only when > 0) and `fade`; only the scrolling one
    /// has `maxLines` (> 0), only the plain one `insertMode`. The line font and its `justifyH` come
    /// from the direct-child `<FontString>`.
    pub(super) fn apply_messageframe(&mut self, el: &Element, wrapper: &Table, dbg: &str) {
        let scrolling = el.tag.eq_ignore_ascii_case("ScrollingMessageFrame");
        let plain = el.tag.eq_ignore_ascii_case("MessageFrame");
        if !scrolling && !plain {
            return;
        }
        if scrolling {
            if let Some(n) = el
                .attr("maxLines")
                .and_then(|v| v.trim().parse::<i64>().ok())
            {
                if n > 0 {
                    self.call(wrapper, "SetMaxLines", n, dbg);
                }
            }
        }
        if plain {
            if let Some(mode) = el.attr("insertMode") {
                self.call(wrapper, "SetInsertMode", mode.trim().to_string(), dbg);
            }
        }
        if let Some(s) = el
            .attr("displayDuration")
            .and_then(|v| v.trim().parse::<f32>().ok())
        {
            if s > 0.0 {
                self.call(wrapper, "SetTimeVisible", s, dbg);
            }
        }
        if let Some(s) = el
            .attr("fadeDuration")
            .and_then(|v| v.trim().parse::<f32>().ok())
        {
            if s > 0.0 {
                self.call(wrapper, "SetFadeDuration", s, dbg);
            }
        }
        if let Some(fade) = el.attr("fade") {
            let on = fade.eq_ignore_ascii_case("true") || fade == "1";
            self.call(wrapper, "SetFading", on, dbg);
        }
    }

    /// `<Slider>` (`0x789580`), VERTICAL from the ctor: the range, `valueStep` and `defaultValue`
    /// apply only when both bounds are present, and a reversed pair is not swapped; `drawLayer` is
    /// the thumb's layer, OVERLAY by default.
    pub(super) fn apply_slider(
        &mut self,
        el: &Element,
        wrapper: &Table,
        self_name: &str,
        dbg: &str,
    ) {
        if !el.tag.eq_ignore_ascii_case("Slider") {
            return;
        }
        if let Some(o) = el.attr("orientation") {
            self.call(wrapper, "SetOrientation", o.to_string(), dbg);
        }
        let parse = |attr: &str| el.attr(attr).and_then(|v| v.trim().parse::<f32>().ok());
        if let (Some(min), Some(max)) = (parse("minValue"), parse("maxValue")) {
            self.call(wrapper, "SetMinMaxValues", (min, max), dbg);
            if let Some(step) = parse("valueStep") {
                self.call(wrapper, "SetValueStep", step, dbg);
            }
            if let Some(v) = parse("defaultValue") {
                self.call(wrapper, "SetValue", v, dbg);
            }
        }
        let layer = el.attr("drawLayer").map(str::to_string);
        for raw in children_named(el, "ThumbTexture") {
            // As for a Button's state textures: `inherits=` expands, and a named thumb is
            // published (`ScrollFrame_OnScrollRangeChanged` reads it by name).
            let expanded = self.expand_region(raw);
            let tt = &expanded;
            if let Some(file) = tt.attr("file") {
                self.call(
                    wrapper,
                    "SetThumbTexture",
                    (file.to_string(), layer.clone()),
                    dbg,
                );
            } else if let Some(c) = children_named(tt, "Color").next().map(color_of) {
                self.call(wrapper, "SetThumbTexture", (c[0], c[1], c[2], c[3]), dbg);
            }
            if let Ok(region) = wrapper.call_method::<Table>("GetThumbTexture", ()) {
                self.apply_parent_key(tt, wrapper, &region);
                if let Some(mode) = tt.attr("alphaMode") {
                    self.call_region(&region, "SetBlendMode", mode.to_string(), dbg);
                }
                self.apply_region_layout(tt, &region, self_name, dbg, FontAttrs::Own);
                if let Some(tc) = tex_coords_of(tt) {
                    self.call_region(&region, "SetTexCoord", tc, dbg);
                }
                if let Some(rname) = tt.name().map(|raw| framexml::resolve_name(raw, self_name)) {
                    crate::script::region::publish_region_name(self.lua(), &rname, &region);
                    if let Err(e) = self.lua().globals().set(rname.clone(), region) {
                        self.report
                            .warnings
                            .push(format!("{dbg}: thumb-texture global '{rname}': {e}"));
                    }
                }
            }
        }
    }

    /// `<ColorSelect>`'s four textures (`0x78b580`, `0x78b850`, `0x78b8a0`, `0x78ba90`): the hue
    /// wheel, the value strip and a thumb for each. The client generates the wheel and the strip,
    /// so a file-less element still creates its region, for layout, hit tests and paint.
    pub(super) fn apply_colorselect(
        &mut self,
        el: &Element,
        wrapper: &Table,
        self_name: &str,
        dbg: &str,
    ) {
        if !el.tag.eq_ignore_ascii_case("ColorSelect") {
            return;
        }
        let layer = el.attr("drawLayer").map(str::to_string);
        for (tag, setter, getter) in [
            (
                "ColorWheelTexture",
                "SetColorWheelTexture",
                "GetColorWheelTexture",
            ),
            (
                "ColorWheelThumbTexture",
                "SetColorWheelThumbTexture",
                "GetColorWheelThumbTexture",
            ),
            (
                "ColorValueTexture",
                "SetColorValueTexture",
                "GetColorValueTexture",
            ),
            (
                "ColorValueThumbTexture",
                "SetColorValueThumbTexture",
                "GetColorValueThumbTexture",
            ),
        ] {
            for raw in children_named(el, tag) {
                let expanded = self.expand_region(raw);
                let tt = &expanded;
                if let Some(file) = tt.attr("file") {
                    self.call(wrapper, setter, (file.to_string(), layer.clone()), dbg);
                } else if let Some(c) = children_named(tt, "Color").next().map(color_of) {
                    self.call(wrapper, setter, (c[0], c[1], c[2], c[3]), dbg);
                } else {
                    self.call(wrapper, setter, (), dbg);
                }
                if let Ok(region) = wrapper.call_method::<Table>(getter, ()) {
                    if let Some(mode) = tt.attr("alphaMode") {
                        self.call_region(&region, "SetBlendMode", mode.to_string(), dbg);
                    }
                    self.apply_region_layout(tt, &region, self_name, dbg, FontAttrs::Own);
                    if let Some(tc) = tex_coords_of(tt) {
                        self.call_region(&region, "SetTexCoord", tc, dbg);
                    }
                    if let Some(rname) = tt.name().map(|raw| framexml::resolve_name(raw, self_name))
                    {
                        // Published both ways: the stock `<ColorValueTexture>` anchors to
                        // `ColorPickerWheel` by name.
                        crate::script::region::publish_region_name(self.lua(), &rname, &region);
                        if let Err(e) = self.lua().globals().set(rname.clone(), region) {
                            self.report
                                .warnings
                                .push(format!("{dbg}: {tag} global '{rname}': {e}"));
                        }
                    }
                }
            }
        }
    }

    /// `<SimpleHTML>` (`0x78a130`): `font=` for all four element fonts (`0x78a17a`), the
    /// `<FontString>` and `<FontStringHeader1..3>` children one each (`0x78a1fe`, through
    /// `0x783c30`), `hyperlinkFormat` (`0x78a540`), and `file=`, a global-string key for `SetText`.
    pub(super) fn apply_simplehtml(&mut self, el: &Element, wrapper: &Table, dbg: &str) {
        if !el.tag.eq_ignore_ascii_case("SimpleHTML") {
            return;
        }
        if let Some(fmt) = el.attr("hyperlinkFormat") {
            self.call(wrapper, "SetHyperlinkFormat", fmt.to_string(), dbg);
        }
        // Read before the children (`0x78a152`), which may override it.
        if let Some(name) = el.attr("font").filter(|n| !n.is_empty()) {
            if self.is_font_object(name) {
                for elem in ["P", "H1", "H2", "H3"] {
                    self.call(wrapper, "SetFontObject", (elem, name.to_string()), dbg);
                }
            } else {
                self.warn_once(
                    &format!("shtmlfont:{name}"),
                    format!("{dbg}: <SimpleHTML font=\"{name}\">: couldn't find font object"),
                );
            }
        }
        for child in &el.children {
            let Some(elem) = crate::script::simplehtml_element_of_xml_tag(&child.tag) else {
                continue;
            };
            let child = &self.expand_region(child);
            self.apply_element_font(child, wrapper, elem, dbg);
        }
        if let Some(raw) = el.attr("file") {
            let text = self.resolve_text(raw, dbg);
            self.call(wrapper, "SetText", text, dbg);
        }
    }

    /// One `<SimpleHTML>` font child's element font, with the same `font=` gate as
    /// [`Self::apply_fontstring_font`].
    fn apply_element_font(&mut self, el: &Element, wrapper: &Table, elem: usize, dbg: &str) {
        let name = ["P", "H1", "H2", "H3"][elem];
        if let Some(inherits) = el.attr("inherits").filter(|n| !n.is_empty()) {
            let resolved = self
                .font_object_through_templates(inherits)
                .unwrap_or_else(|| inherits.to_string());
            self.call(wrapper, "SetFontObject", (name, resolved), dbg);
        }
        match el.attr("font") {
            Some(f) if self.is_font_object(f) => {
                self.call(wrapper, "SetFontObject", (name, f.to_string()), dbg);
            }
            Some(path) => {
                let height = children_named(el, "FontHeight").last().and_then(abs_value);
                let outline = el.attr("outline").map(str::to_string);
                if let Err(e) = crate::script::apply_simplehtml_font_parts(
                    self.lua,
                    wrapper,
                    elem,
                    Some(path.to_string()),
                    height,
                    outline,
                ) {
                    self.report
                        .errors
                        .push(format!("{dbg}: <SimpleHTML> {name} font attrs: {e}"));
                }
            }
            None => {}
        }
        if let Some(c) = children_named(el, "Color").last().map(color_of) {
            self.call(wrapper, "SetTextColor", (name, c[0], c[1], c[2], c[3]), dbg);
        }
        if let Some(sh) = children_named(el, "Shadow").last() {
            if let Some(c) = children_named(sh, "Color").next().map(color_of) {
                self.call(
                    wrapper,
                    "SetShadowColor",
                    (name, c[0], c[1], c[2], c[3]),
                    dbg,
                );
            }
            if let Some((x, y)) = children_named(sh, "Offset").next().map(abs_dim) {
                self.call(
                    wrapper,
                    "SetShadowOffset",
                    (name, x.unwrap_or(0.0), y.unwrap_or(0.0)),
                    dbg,
                );
            }
        }
        if let Some(j) = el.attr("justifyH") {
            self.call(wrapper, "SetJustifyH", (name, j.to_string()), dbg);
        }
        if let Some(j) = el.attr("justifyV") {
            self.call(wrapper, "SetJustifyV", (name, j.to_string()), dbg);
        }
        if let Some(sp) = el
            .attr("spacing")
            .and_then(|v| v.trim().parse::<f32>().ok())
        {
            self.call(wrapper, "SetSpacing", (name, sp), dbg);
        }
    }
}
