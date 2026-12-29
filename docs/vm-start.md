# Starting a worker VM

`devd` starts a stopped worker VM with `gcloud compute instances start`. The service
account that devd uses needs the permission `compute.instances.start`.

When the permission is missing, the start fails with this line, and devd tells the EM
once an hour:

    missing permission compute.instances.start for <service account>; the owner grants role roles/compute.instanceAdmin.v1 on project <project>

The owner makes the grant with this command:

    gcloud projects add-iam-policy-binding <project> --member=serviceAccount:<service account> --role=roles/compute.instanceAdmin.v1
