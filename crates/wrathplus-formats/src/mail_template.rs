//! `MailTemplate.dbc`: the subject and body of a template mail (quest, holiday and achievement
//! mail), which the inbox list carries only as `mailTemplateId`. Build 12340's list handler
//! replaces the row's subject with the template's (`0x572147`), and `GetInboxText` answers its
//! body for a mail that carries none (`0x570da3`).

use std::collections::HashMap;

use anyhow::{Context, Result};
use wrathplus_dbc::{FieldType, Schema, SchemaField};

use crate::dbc::{parse, str_at, u32_at};
use crate::Chain;

const MAIL_TEMPLATE: &str = "DBFilesClient\\MailTemplate.dbc";
/// ID, `Subject_lang` and `Body_lang` (16 locales and flags each).
const MAIL_TEMPLATE_FIELDS: usize = 35;
const COL_SUBJECT_ENUS: usize = 1;
const COL_BODY_ENUS: usize = 18;

/// One `MailTemplate.dbc` row, its enUS text; the body keeps its `$` tokens.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct MailTemplate {
    pub subject: String,
    pub body: String,
}

/// `MailTemplate` id → its row.
#[derive(Default)]
pub struct MailTemplateCatalog {
    rows: HashMap<u32, MailTemplate>,
}

impl MailTemplateCatalog {
    pub fn get(&self, id: u32) -> Option<&MailTemplate> {
        self.rows.get(&id)
    }

    /// Fixture constructor for tests; the live path is [`load_mail_templates`].
    pub fn from_rows(rows: HashMap<u32, MailTemplate>) -> Self {
        Self { rows }
    }

    pub fn len(&self) -> usize {
        self.rows.len()
    }

    pub fn is_empty(&self) -> bool {
        self.rows.is_empty()
    }
}

fn schema() -> Schema {
    let mut s = Schema::new("MailTemplate");
    for i in 0..MAIL_TEMPLATE_FIELDS {
        let ty = if i == COL_SUBJECT_ENUS || i == COL_BODY_ENUS {
            FieldType::String
        } else {
            FieldType::UInt32
        };
        s.add_field(SchemaField::new(format!("F{i}"), ty));
    }
    s
}

/// Load `MailTemplate.dbc` from the patch chain into a [`MailTemplateCatalog`].
pub fn load_mail_templates(chain: &mut Chain) -> Result<MailTemplateCatalog> {
    let bytes = chain
        .read_file(MAIL_TEMPLATE)
        .with_context(|| format!("reading {MAIL_TEMPLATE}"))?;
    let rs = parse(&bytes, schema(), "MailTemplate.dbc")?;
    let mut rows = HashMap::with_capacity(rs.records().len());
    for r in rs.records() {
        let Some(id) = u32_at(r, 0) else { continue };
        rows.insert(
            id,
            MailTemplate {
                subject: str_at(&rs, r, COL_SUBJECT_ENUS).unwrap_or_default(),
                body: str_at(&rs, r, COL_BODY_ENUS).unwrap_or_default(),
            },
        );
    }
    Ok(MailTemplateCatalog { rows })
}

#[cfg(test)]
mod tests {
    use super::load_mail_templates;

    /// The installed table: a riding trainer's letter, its body's `$` tokens unexpanded.
    #[test]
    fn the_installed_table_keeps_subject_and_body_by_id() {
        let data = crate::wow_data_or_skip!();
        let mut chain = crate::open_chain(&data).expect("open chain");
        let cat = load_mail_templates(&mut chain).expect("MailTemplate.dbc");
        let row = cat.get(224).expect("template 224");
        assert_eq!(row.subject, "Learn to Ride in Elwynn Forest");
        assert!(
            row.body.starts_with("Good $gSir:Lady; $n,$B$B"),
            "{}",
            row.body
        );
        assert!(cat.get(0).is_none());
    }
}
