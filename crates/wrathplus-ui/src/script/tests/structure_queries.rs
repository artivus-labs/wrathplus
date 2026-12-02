//! The structure queries `GetChildren`, `GetNumChildren`, `GetRegions` and `GetNumRegions`
//! (`0x773f60`/`0x774180`): they walk `[frame+0x300]` and `[frame+0x1b8]`, whose linkers append at
//! the tail, so values come back oldest first as multiple returns, hidden ones included.

use super::common::script;

#[test]
fn the_structure_queries_report_the_structure() {
    let mut s = script();
    s.set_screen_size(800.0, 600.0);
    s.run(
        r#"
        host = CreateFrame("Frame", "SQHost", UIParent)
        -- children, in creation order; one of them hidden, because a structure query is not a
        -- visibility query and an addon reskinning a frame must still see what is hidden.
        a = CreateFrame("Frame",  "SQChildA", host)
        b = CreateFrame("Button", "SQChildB", host)
        b:Hide()
        c = CreateFrame("Frame",  "SQChildC", host)
        -- regions, in creation order, across two draw layers: a BACKGROUND texture declared FIRST
        -- and an OVERLAY fontstring declared second, so a draw-ordered walk and a creation-ordered
        -- one are distinguishable.
        t1 = host:CreateTexture("SQTexA", "BACKGROUND")
        fs = host:CreateFontString("SQFontB", "OVERLAY")
        t2 = host:CreateTexture("SQTexC", "BACKGROUND")
    "#,
    )
    .unwrap();

    // ── The lists, by name and in order.
    assert_eq!(
        s.eval::<String>(
            "local n = '' for _, v in ipairs({ SQHost:GetChildren() }) do \
             n = n .. v:GetName() .. ' ' end return n"
        )
        .unwrap(),
        "SQChildA SQChildB SQChildC ",
        "children come back in the arena's insertion order — the client's +0x300 child-list order"
    );
    assert_eq!(
        s.eval::<String>(
            "local n = '' for _, v in ipairs({ SQHost:GetRegions() }) do \
             n = n .. v:GetName() .. ' ' end return n"
        )
        .unwrap(),
        "SQTexA SQFontB SQTexC ",
        "regions come back in CREATION order, not draw order — the OVERLAY fontstring stays second"
    );

    // ── The counts are the same walk.
    assert_eq!(
        s.eval::<(usize, usize)>(
            "return SQHost:GetNumChildren(), table.getn({ SQHost:GetChildren() })"
        )
        .unwrap(),
        (3, 3)
    );
    assert_eq!(
        s.eval::<(usize, usize)>(
            "return SQHost:GetNumRegions(), table.getn({ SQHost:GetRegions() })"
        )
        .unwrap(),
        (3, 3)
    );

    // ── Usable objects: pfUI's `StripTextures` tests `v.SetTexture`, then calls it.
    assert_eq!(
        s.eval::<String>(
            "local out = '' for _, v in ipairs({ SQHost:GetRegions() }) do \
             if v.SetTexture then v:SetTexture(nil) out = out .. 'T' else out = out .. 'F' end \
             end return out"
        )
        .unwrap(),
        "TFT",
        "a texture answers SetTexture and a fontstring does not — the StripTextures branch"
    );

    // ── An empty frame returns no values and counts zero.
    assert_eq!(
        s.eval::<(usize, usize, usize)>(
            "local e = CreateFrame(\"Frame\", \"SQEmpty\", UIParent) \
             return e:GetNumChildren(), e:GetNumRegions(), table.getn({ e:GetRegions() })"
        )
        .unwrap(),
        (0, 0, 0)
    );

    // ── A detached region leaves both verbs: `Region:SetParent(nil)` unlinks it from the draw
    //    layer and the region list (`0x77fd10`); our arena keeps the entry, unseen here.
    s.run("SQFontB:SetParent(nil)").unwrap();
    assert_eq!(
        s.eval::<String>(
            "local n = '' for _, v in ipairs({ SQHost:GetRegions() }) do \
             n = n .. v:GetName() .. ' ' end return n"
        )
        .unwrap(),
        "SQTexA SQTexC ",
        "a detached region is gone from the list"
    );
    assert_eq!(
        s.eval::<usize>("return SQHost:GetNumRegions()").unwrap(),
        2,
        "...and from the count, which is the same walk"
    );

    // ── The title region is not in the list: its creation sets `[this+0x9c] = parent` without
    //    the region linker, and `Hide`/`Show` handle `[frame+0xa8]` separately (`0x768060`).
    s.run("SQHost:CreateTitleRegion()").unwrap();
    assert_eq!(
        s.eval::<usize>("return SQHost:GetNumRegions()").unwrap(),
        2,
        "a title region does not join the region list"
    );
    assert_eq!(
        s.eval::<String>(
            "local n = '' for _, v in ipairs({ SQHost:GetRegions() }) do \
             n = n .. v:GetName() .. ' ' end return n"
        )
        .unwrap(),
        "SQTexA SQTexC ",
        "...and does not appear in it"
    );

    // ── A reparented child leaves its old parent's list.
    s.run("SQChildB:SetParent(UIParent)").unwrap();
    assert_eq!(
        s.eval::<String>(
            "local n = '' for _, v in ipairs({ SQHost:GetChildren() }) do \
             n = n .. v:GetName() .. ' ' end return n"
        )
        .unwrap(),
        "SQChildA SQChildC ",
        "a reparented child is gone from its old parent's list"
    );

    // ── XML Button regions (`0x96fed0`): `<Layers>` first, then the state textures and the label
    //    as the loop meets them; `text=` and a CheckButton's own textures come after the loop.
    let doc = crate::framexml::parse(
        r#"<Ui><Button name="SQButton"><Layers><Layer><Texture name="$parentIcon"/></Layer></Layers>
            <HighlightTexture name="$parentH"/><ButtonText name="$parentText"/>
            <NormalTexture name="$parentN"/></Button>
            <CheckButton name="SQCheck" text="X"><CheckedTexture name="$parentC"/></CheckButton></Ui>"#,
    )
    .unwrap();
    assert!(crate::loader::load(&s, &doc, &|_| None).errors.is_empty());
    assert_eq!(
        s.eval::<String>(
            "local n = '' for _, f in ipairs({ SQButton, SQCheck }) do for _, v in \
             ipairs({ f:GetRegions() }) do n = n .. (v:GetName() or v:GetObjectType()) .. ' ' end \
             n = n .. '| ' end return n"
        )
        .unwrap(),
        "SQButtonIcon SQButtonH SQButtonText SQButtonN | FontString SQCheckC | "
    );
}

/// A Button that redeclares a template's state texture or label: 12340 makes a new region for
/// each element (`0x815f40`, `0x815fa0`), appended as it is made, and the slot store destroys the
/// one it replaces (`0x96f920`, label `0x96f7b0`, CheckButton `0x962559`). The old region leaves
/// the list and its handle goes stale; the new one is at the tail.
#[test]
fn a_redeclared_button_region_replaces_the_templates_at_the_tail() {
    let s = script();
    let doc = crate::framexml::parse(
        r#"<Ui><Button name="RDTemplate" virtual="true">
              <NormalTexture name="$parentOldN" file="Interface\Old"/>
              <ButtonText name="$parentOldText" text="old"/>
              <PushedTexture name="$parentP"/></Button>
            <Button name="RDButton" inherits="RDTemplate">
              <NormalTexture name="$parentNewN" file="Interface\New"/>
              <ButtonText name="$parentNewText" text="new"/></Button>
            <Button name="RDAnonTemplate" virtual="true"><ButtonText/><NormalTexture/></Button>
            <Button name="RDAnon" inherits="RDAnonTemplate"><ButtonText/></Button>
            <CheckButton name="RDCheckTemplate" virtual="true">
              <CheckedTexture name="$parentOldC"/><NormalTexture name="$parentN"/></CheckButton>
            <CheckButton name="RDCheck" inherits="RDCheckTemplate" text="X">
              <CheckedTexture name="$parentNewC"/></CheckButton>
            <CheckButton name="RDPlain" inherits="RDCheckTemplate" text="X"/></Ui>"#,
    )
    .unwrap();
    let report = crate::loader::load(&s, &doc, &|_| None);
    assert!(report.errors.is_empty(), "{:?}", report.errors);
    let regions = |frame: &str| {
        s.eval::<String>(&format!(
            "local n = {{}} for _, v in ipairs({{ {frame}:GetRegions() }}) do \
             n[#n + 1] = v:GetName() or v:GetObjectType() end return table.concat(n, ' ')"
        ))
        .unwrap()
    };
    assert_eq!(
        regions("RDButton"),
        "RDButtonP RDButtonNewN RDButtonNewText",
        "the template's texture and label are gone; the new ones are at the tail"
    );
    assert_eq!(
        s.eval::<String>(
            "return RDButton:GetNormalTexture():GetName() .. ' ' .. \
             RDButton:GetNormalTexture():GetTexture() .. ' ' .. \
             RDButton:GetFontString():GetName() .. ' ' .. RDButton:GetText()"
        )
        .unwrap(),
        "RDButtonNewN Interface\\New RDButtonNewText new"
    );
    // The destroyed regions' old globals are dead handles, as a freed region's are.
    for old in ["RDButtonOldN", "RDButtonOldText"] {
        assert!(
            s.eval::<bool>(&format!("return not pcall({old}.GetName, {old})"))
                .unwrap(),
            "{old} must be stale"
        );
    }
    assert_eq!(
        regions("RDAnon"),
        "Texture FontString",
        "an unnamed label is replaced too, not reused in place"
    );
    // A CheckButton's checked texture is replaced the same way; one that redeclares nothing keeps
    // the template's regions in document order, its `text=` label before the checked texture.
    assert_eq!(regions("RDCheck"), "RDCheckN FontString RDCheckNewC");
    assert_eq!(regions("RDPlain"), "RDPlainN FontString RDPlainOldC");
}
