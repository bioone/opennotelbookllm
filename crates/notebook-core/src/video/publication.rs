//! All expensive preparation happens outside the workspace's writer lock.
//! Only a revalidated render can install files and advance the database head.
use super::render_files::RenderFiles;
use super::*;
use crate::studio_jobs::Ticket;

pub(super) struct Render {
    pub(super) id: String,
    pub(super) deck: String,
    pub(super) drafts: Vec<SceneDraft>,
    pub(super) target: Option<i64>,
    pub(super) previous: Vec<(i64, String)>,
}

pub(super) struct Prepared {
    files: RenderFiles,
    intent: recovery::Intent,
    planned: Vec<Planned>,
    rebuilt: Vec<(i64, String)>,
    final_sha: String,
    vtt_sha: String,
    srt_sha: String,
    duration_check: String,
}

impl Render {
    pub(super) async fn run(mut self, state: &AppState, task: Ticket) -> Result<Value> {
        tasks::check(state, &task).await?;
        let workspace = state.clone();
        let (render, prepared) = tokio::task::spawn_blocking(move || {
            let prepared = self.prepare(&workspace)?;
            Ok::<_, ApiError>((self, prepared))
        })
        .await
        .map_err(|_| ApiError::internal("视频合成任务中断"))??;
        let workspace = state.clone();
        state
            .db(move |db| {
                render.commit(&workspace, db, prepared, |tx, id, sha| {
                    task.publish(tx, id, Some(sha))
                })
            })
            .await
    }

    pub(super) fn prepare(&mut self, state: &AppState) -> Result<Prepared> {
        let files = RenderFiles::prepare(state, &self.id, self.target.is_some())?;
        let directory = &files.prepared;
        let planned = plan_scenes(directory, std::mem::take(&mut self.drafts))?;
        let mut rebuilt = Vec::new();
        for scene in &planned {
            store_narration(directory, scene)?;
            let bytes = segment_bytes(scene);
            let sha = digest(&bytes);
            let pos = scene.draft.position;
            if self
                .previous
                .iter()
                .any(|(position, old)| *position == pos && *old == sha)
            {
                continue;
            }
            write_file(&directory.join(format!("scene-{pos}.pkg")), &bytes)?;
            decode_package(&bytes)?;
            rebuilt.push((pos, sha));
        }
        let packaged = final_bytes(&planned);
        let decoded = decode_package(&packaged)?;
        let srt = srt(&decoded.cues);
        write_file(&directory.join("final.vtt"), decoded.vtt.as_bytes())?;
        write_file(&directory.join("final.srt"), srt.as_bytes())?;
        write_file(&directory.join("storyboard.pkg"), &packaged)?;
        let recorded = std::fs::read_to_string(directory.join("encode.json"))
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok());
        let encoded = encode_video(directory, &planned, recorded.as_ref());
        if recorded.as_ref().is_some_and(|old| old["produced"] == true)
            && matches!(&encoded,EncoderState::Degraded{reason,..} if *reason!="missing_narration_audio")
        {
            return Err(ApiError::internal("本次视频编码失败，已保留上一版视频"));
        }
        write_file(
            &directory.join("encode.json"),
            &serde_json::to_vec(&encoder_record(directory, &encoded))?,
        )?;
        let planned_ms = planned.last().map(|scene| scene.end_ms).unwrap_or(0);
        Ok(Prepared {
            intent: files.intent(self.target.is_some())?,
            files,
            planned,
            rebuilt,
            final_sha: digest(&packaged),
            vtt_sha: digest(decoded.vtt.as_bytes()),
            srt_sha: digest(srt.as_bytes()),
            duration_check: duration_check(&encoded, planned_ms).to_string(),
        })
    }

    pub(super) fn commit(
        &self,
        state: &AppState,
        db: &mut rusqlite::Connection,
        prepared: Prepared,
        publish_job: impl FnOnce(&rusqlite::Connection, &str, &str) -> Result<()>,
    ) -> Result<Value> {
        prepared.intent.arm(db, &self.id)?;
        let result = self.publish(state, db, prepared, publish_job);
        if result.is_err() {
            // Ordinary failures already roll back through RenderFiles::drop.
            // Verify it finished before releasing the durable recovery marker.
            recovery::recover(db, &state.assets, &self.id)?;
        }
        result
    }

    fn publish(
        &self,
        state: &AppState,
        db: &mut rusqlite::Connection,
        mut prepared: Prepared,
        publish_job: impl FnOnce(&rusqlite::Connection, &str, &str) -> Result<()>,
    ) -> Result<Value> {
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let deck = crate::slides::load_deck(&tx, &self.deck)?;
        let pages = deck["pages"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        let previous = scene_revision::audits(&tx, &self.id)?;
        if self.target.is_none() {
            if pages.len() != prepared.planned.len() {
                return Err(crate::jobs::conflict("生成期间幻灯片发生变化，请重新核对"));
            }
            tx.execute("INSERT INTO video_renders(id,deck_id,notebook_id,final_sha256,created_at,updated_at)
                 VALUES(?1,?2,?3,'',?4,?4)",params![self.id,self.deck,deck["notebook_id"].as_str(),now()])?;
        }
        for (index, scene) in prepared.planned.iter().enumerate() {
            let draft = &scene.draft;
            let pos = draft.position;
            if self.target.is_some_and(|target| target != pos) {
                continue;
            }
            let current = if self.target.is_some() {
                pages.iter().find(|page| page["id"] == draft.audit.page_id)
            } else {
                pages.get(index)
            };
            if !current.is_some_and(|page| scene_revision::same_page(&draft.audit, page)) {
                return Err(crate::jobs::conflict(
                    "生成期间幻灯片发生变化，请重新核对后再生成讲解视频",
                ));
            }
            let mut evidence = draft.audit.evidence.clone();
            evidence["binding"] =
                scene_revision::binding(draft, narration_digest(&prepared.files.prepared, pos));
            if let Some(prior) = previous.get(&pos) {
                reviews::carry_forward(&mut evidence, &prior.evidence);
            }
            tx.execute(
                "INSERT INTO explainer_scenes(render_id,position,page_id,page_hash,review_state,evidence_json,updated_at)
                 VALUES(?1,?2,?3,?4,?5,?6,?7)
                 ON CONFLICT(render_id,position) DO UPDATE SET page_id=excluded.page_id,page_hash=excluded.page_hash,
                 review_state=excluded.review_state,evidence_json=excluded.evidence_json,updated_at=excluded.updated_at
                 WHERE evidence_json<>excluded.evidence_json",
                params![self.id,pos,draft.audit.page_id,draft.audit.page_hash,draft.audit.review,evidence.to_string(),now()],
            )?;
            if let Some((_, sha)) = prepared.rebuilt.iter().find(|(p, _)| *p == pos) {
                tx.execute(
                    "INSERT INTO video_scenes(render_id,position,narration,subtitle,slide_text,segment_sha256,built_at)
                     VALUES(?1,?2,?3,?4,?5,?6,?7)
                     ON CONFLICT(render_id,position) DO UPDATE SET narration=excluded.narration,subtitle=excluded.subtitle,
                     slide_text=excluded.slide_text,segment_sha256=excluded.segment_sha256,built_at=excluded.built_at",
                    params![self.id,pos,draft.narration,draft.subtitle,draft.slide_text,sha,now()],
                )?;
            }
        }
        tx.execute(
            "INSERT INTO explainer_videos(render_id,deck_id,duration_check_json,vtt_sha256,srt_sha256,updated_at)
             VALUES(?1,?2,?3,?4,?5,?6)
             ON CONFLICT(render_id) DO UPDATE SET duration_check_json=excluded.duration_check_json,
             vtt_sha256=excluded.vtt_sha256,srt_sha256=excluded.srt_sha256,updated_at=excluded.updated_at",
            params![self.id,self.deck,prepared.duration_check,prepared.vtt_sha,prepared.srt_sha,now()],
        )?;
        if tx.execute(
            "UPDATE video_renders SET final_sha256=?2,updated_at=?3 WHERE id=?1 AND deck_id=?4",
            params![self.id, prepared.final_sha, now(), self.deck],
        )? != 1
        {
            return Err(crate::jobs::conflict("原视频已变化，请重新打开"));
        }
        let rebuilt = prepared
            .rebuilt
            .iter()
            .map(|(pos, _)| *pos)
            .collect::<Vec<_>>();
        publish_job(&tx, &self.id, &prepared.final_sha)?;
        prepared.files.install(self.target.is_some())?;
        let detail = load_video(state, &tx, &self.id, &rebuilt)?;
        recovery::clear(&tx, &self.id)?;
        tx.commit()?;
        prepared.files.committed();
        Ok(detail)
    }
}
