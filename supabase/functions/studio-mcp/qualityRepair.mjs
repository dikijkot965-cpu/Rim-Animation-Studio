export function planMinimalRepairs(report, sceneRevision) {
  if (!report || report.schemaVersion !== 1 || typeof sceneRevision !== 'string' || !sceneRevision) throw new TypeError('A valid QC report and sceneRevision are required');
  const proposals=[];
  for (const finding of report.findings ?? []) {
    if (finding.type==='motion_jump'||finding.type==='motion_acceleration') proposals.push({finding:finding.type,frame:finding.frame,action:'review_adjacent_keyframes',scope:'affected_character_only',preserve:['character_identity','wardrobe','unrelated_layers'],requiresApproval:true});
    else if (finding.type==='possible_flicker') proposals.push({finding:finding.type,frame:finding.frame,action:'inspect_temporal_exposure_and_layer_visibility',scope:'affected_transition_only',preserve:['scene_geometry','character_design','camera_path'],requiresApproval:true});
    else if (finding.type==='appearance_drift'||finding.type==='clothing_drift') proposals.push({finding:finding.type,frame:finding.frame,characterId:finding.characterId,action:'restore_reference_signature_for_affected_character',scope:'single_character_single_frame',preserve:['all_other_characters','background','camera','unrelated_keyframes'],requiresApproval:true});
    else if (finding.type==='pose_joint_limit_violation') proposals.push({finding:finding.type,frame:finding.frame,characterId:finding.characterId,boneId:finding.boneId,action:'clamp_pose_rotation_to_declared_joint_limits',scope:'single_bone_single_keyframe',preserve:['other_bones','other_keyframes','character_design','unrelated_layers'],requiresApproval:true});
    else if (finding.type==='exposure_clipping') proposals.push({finding:finding.type,frame:finding.frame,action:'propose_local_exposure_adjustment',scope:'affected_frame_or_light_only',preserve:['composition','palette_intent','character_assets'],requiresApproval:true});
  }
  return {schemaVersion:1,sceneRevision,mode:'proposal-only',automaticMutation:false,proposals};
}
